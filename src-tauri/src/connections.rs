//! Saved gateway connections.
//!
//! `connections.json` in the app data directory lists every gateway the user
//! signed in to, without secrets. Each connection's `Login` (password or
//! Hermes Cloud tokens) lives in its own secret slot, keyed by the
//! connection id (see `secrets::Slot`). One connection is active at a time;
//! the gateway socket always belongs to the active one.
//!
//! Releases up to v0.9.0 kept a single login. The first `open` after an update
//! moves it into a connection named "Padrão" and only then removes the old
//! entry, so a failure part way never loses the sign-in.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};

use futures_util::future::{BoxFuture, WeakShared};
use serde::{Deserialize, Serialize};

use crate::secrets::{self, Login, Slot};

const FILE_NAME: &str = "connections.json";
const VERSION: u32 = 1;
const MIGRATED_NAME: &str = "Padrão";
const NAME_LIMIT: usize = 40;

/// Accent colors a connection can take. New connections get the first one
/// not in use yet.
pub const PALETTE: [&str; 8] = [
    "#3b82f6", "#10b981", "#f59e0b", "#ef4444", "#8b5cf6", "#ec4899", "#14b8a6", "#64748b",
];

/// Read-modify-write of the book happens from several command threads.
static LOCK: Mutex<Access> = Mutex::new(Access {
    cloud: None,
    logins: BTreeMap::new(),
});

type Refresh = BoxFuture<'static, Result<Login, String>>;
type InFlight = Mutex<Option<WeakShared<Refresh>>>;
pub type LoginLock = Arc<InFlight>;
const CANCELLED: &str = "cancelled|Sign-in superseded";

struct Access {
    cloud: Option<String>,
    // Only live dials and HTTP calls keep a login alive across reconnects.
    logins: BTreeMap<String, Weak<InFlight>>,
}

fn access() -> MutexGuard<'static, Access> {
    LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Access {
    fn login(&mut self, id: &str) -> LoginLock {
        if let Some(lock) = self.logins.get(id).and_then(Weak::upgrade) {
            return lock;
        }
        self.logins.retain(|_, lock| lock.strong_count() != 0);
        let lock = LoginLock::default();
        self.logins.insert(id.into(), Arc::downgrade(&lock));
        lock
    }

    fn owns(&self, id: &str, owner: &LoginLock) -> bool {
        self.logins
            .get(id)
            .is_some_and(|lock| lock.ptr_eq(&Arc::downgrade(owner)))
    }

    fn saved(&self, dir: &Path, id: &str, owner: &LoginLock) -> Result<Login, String> {
        if !self.owns(id, owner) {
            return Err(CANCELLED.into());
        }
        secrets::load(dir, Slot::Connection(id))?.ok_or_else(|| CANCELLED.into())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Connection {
    pub id: String,
    pub name: String,
    /// `"password"` or `"oauth"`, as on `Login`.
    pub auth: String,
    pub server_url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub color: String,
    /// Unix seconds of the last activation; 0 when never used.
    #[serde(default)]
    pub last_used: i64,
    /// Gateway on this host the app works with: an id from the host's own
    /// list (`/api/gateway-connections`), reached through its relay. Empty
    /// for the host's own gateway.
    #[serde(default)]
    pub route: String,
    /// The secret was forgotten (signed out or disconnected). The entry stays
    /// so the form can start with its address and user name.
    #[serde(default)]
    pub signed_out: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Book {
    pub version: u32,
    #[serde(default)]
    pub active: Option<String>,
    #[serde(default)]
    pub connections: Vec<Connection>,
}

impl Book {
    fn empty() -> Self {
        Self {
            version: VERSION,
            active: None,
            connections: Vec::new(),
        }
    }

    pub fn active(&self) -> Option<&Connection> {
        let id = self.active.as_deref()?;
        self.connections.iter().find(|item| item.id == id)
    }

    fn get_mut(&mut self, id: &str) -> Option<&mut Connection> {
        self.connections.iter_mut().find(|item| item.id == id)
    }

    fn next_color(&self) -> String {
        PALETTE
            .iter()
            .find(|color| !self.connections.iter().any(|item| item.color == **color))
            .unwrap_or(&PALETTE[self.connections.len() % PALETTE.len()])
            .to_string()
    }

    fn unique_name(&self, wanted: &str, except: Option<&str>) -> String {
        let taken = |name: &str| {
            self.connections.iter().any(|item| {
                Some(item.id.as_str()) != except && item.name.eq_ignore_ascii_case(name)
            })
        };
        if !taken(wanted) {
            return wanted.to_string();
        }
        (2..)
            .map(|index| format!("{wanted} {index}"))
            .find(|name| !taken(name))
            .expect("an unused suffix exists")
    }

    /// The saved connection a fresh sign-in belongs to: same address and kind,
    /// and the same user for password logins.
    fn find_matching(&self, login: &Login) -> Option<String> {
        let auth = auth_of(login);
        self.connections
            .iter()
            .find(|item| {
                item.server_url == login.server_url
                    && item.auth == auth
                    && (login.is_oauth() || item.username == login.username)
            })
            .map(|item| item.id.clone())
    }
}

fn auth_of(login: &Login) -> String {
    if login.is_oauth() {
        "oauth".into()
    } else {
        "password".into()
    }
}

fn book_path(dir: &Path) -> PathBuf {
    dir.join(FILE_NAME)
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

fn new_id() -> Result<String, String> {
    let mut raw = [0u8; 6];
    getrandom::getrandom(&mut raw).map_err(|error| format!("locked|{error}"))?;
    let hex: String = raw.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(format!("c_{hex}"))
}

/// Short default name for a new connection: the host of its address.
fn default_name(server_url: &str) -> String {
    reqwest::Url::parse(server_url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_string))
        .map(|host| host.split('.').next().unwrap_or(&host).to_string())
        .filter(|host| !host.is_empty())
        .unwrap_or_else(|| "Gateway".into())
}

fn clean_name(name: &str) -> Result<String, String> {
    let trimmed: String = name.trim().chars().take(NAME_LIMIT).collect();
    if trimmed.is_empty() {
        return Err("invalid_connection|Connection name is required".into());
    }
    Ok(trimmed)
}

fn read(dir: &Path) -> Result<Option<Book>, String> {
    secrets::read_json(&book_path(dir))
}

/// Write to a temporary file and rename, so a crash never leaves half a book.
fn write(dir: &Path, book: &Book) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|error| format!("locked|{error}"))?;
    let payload = serde_json::to_vec_pretty(book).map_err(|error| format!("locked|{error}"))?;
    let temporary = dir.join(format!("{FILE_NAME}.tmp"));
    fs::write(&temporary, payload).map_err(|error| format!("locked|{error}"))?;
    fs::rename(&temporary, book_path(dir)).map_err(|error| format!("locked|{error}"))?;
    Ok(())
}

/// Store a secret and read it back before anything depends on it.
fn save_verified(dir: &Path, id: &str, login: &Login) -> Result<(), String> {
    secrets::save_login(dir, Slot::Connection(id), login, true)?;
    if secrets::load(dir, Slot::Connection(id))?.as_ref() == Some(login) {
        Ok(())
    } else {
        Err("locked|The saved sign-in could not be read back".into())
    }
}

/// Move the single pre-connections login into a connection named "Padrão".
/// The old entry is removed only after the new secret and the book are on disk.
fn migrate(dir: &Path) -> Result<Book, String> {
    let Some(login) = secrets::load(dir, Slot::Legacy)? else {
        return Ok(Book::empty());
    };
    let mut book = Book::empty();
    let id = new_id()?;
    save_verified(dir, &id, &login)?;
    book.connections.push(Connection {
        id: id.clone(),
        name: MIGRATED_NAME.into(),
        auth: auth_of(&login),
        server_url: login.server_url.clone(),
        username: login.username.clone(),
        color: book.next_color(),
        last_used: now(),
        route: String::new(),
        signed_out: false,
    });
    book.active = Some(id);
    write(dir, &book)?;
    if let Err(error) = secrets::clear(dir, Slot::Legacy) {
        // The book already points at the new slot, so a leftover old entry is
        // never read again.
        eprintln!("hermes-bot: could not remove the old sign-in entry ({error})");
    }
    Ok(book)
}

fn open_locked(dir: &Path) -> Result<Book, String> {
    match read(dir)? {
        Some(book) => Ok(book),
        None => migrate(dir),
    }
}

fn with_book<T>(
    dir: &Path,
    body: impl FnOnce(&mut Book, &mut Access) -> Result<T, String>,
) -> Result<T, String> {
    let mut access = access();
    let mut book = open_locked(dir)?;
    let before = book.clone();
    let value = body(&mut book, &mut access)?;
    if book != before {
        write(dir, &book)?;
    }
    Ok(value)
}

/// The book, migrating an older install first.
pub fn open(dir: &Path) -> Result<Book, String> {
    let _guard = access();
    open_locked(dir)
}

/// The active connection and its stored sign-in, if any.
pub fn active_login(dir: &Path) -> Result<Option<(Connection, Option<Login>)>, String> {
    let _guard = access();
    active_locked(dir)
}

fn active_locked(dir: &Path) -> Result<Option<(Connection, Option<Login>)>, String> {
    let book = open_locked(dir)?;
    let Some(active) = book.active().cloned() else {
        return Ok(None);
    };
    let login = if active.signed_out {
        None
    } else {
        secrets::load(dir, Slot::Connection(&active.id))?
    };
    Ok(Some((active, login)))
}

pub fn dial_login(dir: &Path) -> Result<(String, Login, LoginLock), String> {
    let mut access = access();
    let Some((entry, Some(mut login))) = active_locked(dir)? else {
        return Err("invalid_credentials|Sign in first".into());
    };
    login.relay = entry.route;
    let lock = if login.is_oauth() {
        access.login(&entry.id)
    } else {
        LoginLock::default()
    };
    Ok((entry.id, login, lock))
}

pub fn saved_login(dir: &Path, id: &str, owner: &LoginLock) -> Result<Login, String> {
    access().saved(dir, id, owner)
}

pub fn owns_login(id: &str, owner: &LoginLock) -> bool {
    access().owns(id, owner)
}

pub fn store_refreshed(
    dir: &Path,
    id: &str,
    owner: &LoginLock,
    expected: &Login,
    next: &Login,
) -> Result<(), String> {
    let guard = access();
    let saved = guard.saved(dir, id, owner)?;
    if !saved.same_tokens(expected) {
        return Err(CANCELLED.into());
    }
    secrets::save(dir, Slot::Connection(id), next)
}

pub fn begin_cloud(id: String) {
    access().cloud = Some(id);
}

pub fn cancel_cloud(id: &str) {
    let mut guard = access();
    if guard.cloud.as_deref() == Some(id) {
        guard.cloud = None;
    }
}

/// Save a fresh sign-in. It updates the matching saved connection or adds a
/// new one, makes it active, and returns its id.
pub fn remember(dir: &Path, login: &Login) -> Result<String, String> {
    commit_login(dir, login, None)
}

pub fn commit_login(dir: &Path, login: &Login, cloud: Option<&str>) -> Result<String, String> {
    with_book(dir, |book, access| {
        if cloud.is_some() && access.cloud.as_deref() != cloud {
            return Err(CANCELLED.into());
        }
        access.cloud = None;
        let existing = book.find_matching(login);
        let new_slot = existing.is_none();
        let id = match existing {
            Some(id) => id,
            None => {
                let id = new_id()?;
                let name = book.unique_name(&default_name(&login.server_url), None);
                let color = book.next_color();
                book.connections.push(Connection {
                    id: id.clone(),
                    name,
                    auth: auth_of(login),
                    server_url: login.server_url.clone(),
                    username: login.username.clone(),
                    color,
                    last_used: 0,
                    route: String::new(),
                    signed_out: false,
                });
                id
            }
        };
        access.logins.remove(&id);
        secrets::save_login(dir, Slot::Connection(&id), login, new_slot)?;
        let entry = book
            .get_mut(&id)
            .expect("connection was just found or added");
        entry.username = login.username.clone();
        entry.last_used = now();
        entry.signed_out = false;
        book.active = Some(id.clone());
        Ok(id)
    })
}

/// Sign out of the active connection: its secret is removed, the connection
/// stays in the list so the next sign-in starts with its address.
pub fn forget_active(dir: &Path) -> Result<(), String> {
    forget(dir, None)
}

/// Forget one connection's secret and keep the entry, active or not.
pub fn disconnect(dir: &Path, id: &str) -> Result<(), String> {
    forget(dir, Some(id))
}

fn forget(dir: &Path, target: Option<&str>) -> Result<(), String> {
    let mut access = access();
    if target.is_none() {
        access.cloud = None;
    }
    let mut book = open_locked(dir)?;
    let Some(id) = target.map(str::to_owned).or_else(|| book.active.clone()) else {
        return Ok(());
    };
    let entry = book
        .get_mut(&id)
        .ok_or_else(|| "invalid_connection|Unknown connection".to_string())?;
    access.logins.remove(&id);
    // 即使钥匙串拒删，重启也不能使用残留登录。两项写入互不短路。
    entry.signed_out = true;
    write(dir, &book).and(secrets::clear(dir, Slot::Connection(&id)))
}

pub fn activate(dir: &Path, id: &str) -> Result<(), String> {
    with_book(dir, |book, access| {
        access.cloud = None;
        let entry = book
            .get_mut(id)
            .ok_or_else(|| "invalid_connection|Unknown connection".to_string())?;
        entry.last_used = now();
        book.active = Some(id.to_string());
        Ok(())
    })
}

/// Pick which of the host's gateways the active connection opens.
pub fn set_route(dir: &Path, route: &str) -> Result<(), String> {
    let route = route.trim();
    if route.len() > 200 || route.chars().any(|ch| ch.is_control() || ch == '/') {
        return Err("invalid_connection|Gateway id is not valid".into());
    }
    with_book(dir, |book, access| {
        access.cloud = None;
        let id = book
            .active
            .clone()
            .ok_or_else(|| "invalid_credentials|Sign in first".to_string())?;
        let entry = book
            .get_mut(&id)
            .expect("the active connection is in the book");
        entry.route = route.to_string();
        Ok(())
    })
}

/// Rename a connection or change its color.
pub fn update(dir: &Path, id: &str, name: &str, color: &str) -> Result<(), String> {
    let name = clean_name(name)?;
    if !PALETTE.contains(&color) {
        return Err("invalid_connection|Unknown color".into());
    }
    with_book(dir, |book, _| {
        let name = book.unique_name(&name, Some(id));
        let entry = book
            .get_mut(id)
            .ok_or_else(|| "invalid_connection|Unknown connection".to_string())?;
        entry.name = name;
        entry.color = color.to_string();
        Ok(())
    })
}

/// Remove a connection and its secret. Removing the active one leaves no
/// connection active.
pub fn remove(dir: &Path, id: &str) -> Result<(), String> {
    with_book(dir, |book, access| {
        if !book.connections.iter().any(|item| item.id == id) {
            return Err("invalid_connection|Unknown connection".into());
        }
        access.logins.remove(id);
        secrets::clear(dir, Slot::Connection(id))?;
        book.connections.retain(|item| item.id != id);
        if book.active.as_deref() == Some(id) {
            book.active = None;
        }
        Ok(())
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn login_lock(id: &str) -> LoginLock {
        access().login(id)
    }

    /// Serializes tests that switch the secret backend through the environment.
    pub(crate) static ENV: Mutex<()> = Mutex::new(());

    pub(crate) struct Sandbox {
        pub dir: PathBuf,
        _guard: std::sync::MutexGuard<'static, ()>,
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            #[cfg(not(target_os = "android"))]
            secrets::test_keyring::reset();
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    pub(crate) fn sandbox(name: &str) -> Sandbox {
        let guard = ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        unsafe { std::env::set_var("HERMES_BOT_SECRET_BACKEND", "file") };
        let dir =
            std::env::temp_dir().join(format!("hermes-connections-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Sandbox { dir, _guard: guard }
    }

    fn password(server: &str, user: &str, secret: &str) -> Login {
        Login {
            server_url: server.into(),
            username: user.into(),
            password: secret.into(),
            ..Login::default()
        }
    }

    fn cloud(server: &str, token: &str) -> Login {
        Login {
            server_url: server.into(),
            auth: "oauth".into(),
            access_token: token.into(),
            refresh_token: format!("{token}-refresh"),
            expires_at: 1_900_000_000,
            ..Login::default()
        }
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn refused_replacement_cannot_report_success_and_reload_the_old_login() {
        use secrets::test_keyring::LOCKED;
        let sandbox = sandbox("refused-replacement");
        let dir = &sandbox.dir;
        let a = cloud("https://same.example", "first");
        let b = cloud(&a.server_url, "second");
        LOCKED.set(Some(false));
        let id = remember(dir, &a).unwrap();
        assert!(!secrets::in_fallback_file(dir, &id));
        LOCKED.set(Some(true));
        let result = remember(dir, &b);
        let fallback = secrets::in_fallback_file(dir, &id);
        let reads_b_while_locked = active_login(dir)
            .unwrap()
            .and_then(|(_, login)| login)
            .is_some_and(|login| login.access_token == b.access_token);
        LOCKED.set(Some(false));
        let (active, loaded) = active_login(dir).unwrap().unwrap();
        let dial = dial_login(dir);
        assert_eq!(id, active.id);
        let reads_a = loaded
            .as_ref()
            .is_some_and(|login| login.access_token == a.access_token);
        let dials_a = dial
            .as_ref()
            .is_ok_and(|(_, login, _)| login.access_token == a.access_token);
        assert!(matches!(&result, Err(error) if error.starts_with("locked|")));
        assert!(!fallback && !reads_b_while_locked && reads_a && dials_a);
        assert!(
            result.is_err() || (loaded.is_some_and(|login| login.access_token == b.access_token)
                && dial.is_ok_and(|(_, login, _)| login.access_token == b.access_token)),
            "save succeeded: fallback={fallback}, reads_b_while_locked={reads_b_while_locked}, reads_a={reads_a}, dials_a={dials_a}"
        );
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn missing_keychain_keeps_the_private_file_fallback() {
        use secrets::test_keyring::LOCKED;
        let sandbox = sandbox("missing-keychain");
        let dir = &sandbox.dir;
        let login = password("https://missing.example", "user", "fixture");
        LOCKED.set(Some(true));
        let id = remember(dir, &login).unwrap();
        assert!(secrets::in_fallback_file(dir, &id));
        assert!(dial_login(dir).unwrap().1.password == login.password);
        let next = password(&login.server_url, &login.username, "replacement");
        // 旧版也能留下相同的文件和被锁的旧副本。仅凭文件不能认定旧槽为空。
        assert!(remember(dir, &next).unwrap_err().starts_with("locked|"));
        assert!(dial_login(dir).unwrap().1.password == login.password);
        LOCKED.set(Some(false));
        assert!(dial_login(dir).unwrap().1.password == login.password);
        assert_eq!(remember(dir, &next).unwrap(), id);
        assert!(dial_login(dir).unwrap().1.password == next.password);
        assert!(!secrets::in_fallback_file(dir, &id));
        forget_active(dir).unwrap();
        assert!(!secrets::in_fallback_file(dir, &id));
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn a_private_file_cannot_prove_that_the_locked_keychain_is_empty() {
        use secrets::test_keyring::LOCKED;
        let sandbox = sandbox("locked-with-file");
        let dir = &sandbox.dir;
        LOCKED.set(Some(false));
        let first = password("https://missing.example", "user", "earlier");
        let id = remember(dir, &first).unwrap();
        LOCKED.set(None);
        let file = password(&first.server_url, &first.username, "fixture");
        assert_eq!(remember(dir, &file).unwrap(), id);
        LOCKED.set(Some(true));
        assert!(dial_login(dir).unwrap().1.password == file.password);
        let next = password(&first.server_url, &first.username, "replacement");
        assert!(remember(dir, &next).unwrap_err().starts_with("locked|"));
        assert!(dial_login(dir).unwrap().1.password == file.password);
        LOCKED.set(Some(false));
        assert!(matches!(dial_login(dir), Err(error) if error.starts_with("locked|")));
        LOCKED.set(None);
        secrets::clear(dir, Slot::Connection(&id)).unwrap();
        LOCKED.set(Some(false));
        assert!(
            secrets::load(dir, Slot::Connection(&id))
                .unwrap()
                .unwrap()
                .password
                == first.password
        );
    }

    #[test]
    fn a_book_write_failure_still_attempts_physical_logout() {
        let sandbox = sandbox("book-write-refused");
        let dir = &sandbox.dir;
        let id = remember(dir, &cloud("https://a.example", "first")).unwrap();
        fs::create_dir(dir.join(format!("{FILE_NAME}.tmp"))).unwrap();
        assert!(forget_active(dir).unwrap_err().starts_with("locked|"));
        assert!(secrets::load(dir, Slot::Connection(&id)).unwrap().is_none());
        assert!(dial_login(dir).is_err());
    }

    #[test]
    fn only_the_pending_cloud_login_can_commit() {
        let sandbox = sandbox("pending-cloud");
        let dir = &sandbox.dir;
        let late = cloud("https://cloud.example", "first");
        let password = password("https://b.example", "b", "fixture");
        let b = remember(dir, &password).unwrap();
        let refused = || {
            assert_eq!(
                commit_login(dir, &late, Some("old")).unwrap_err(),
                CANCELLED
            );
            assert_eq!(open(dir).unwrap().active.as_deref(), Some(b.as_str()));
        };
        begin_cloud("old".into());
        cancel_cloud("old");
        refused();
        begin_cloud("old".into());
        forget_active(dir).unwrap();
        refused();
        assert!(active_login(dir).unwrap().unwrap().1.is_none());
        begin_cloud("old".into());
        remember(dir, &password).unwrap();
        refused();
        begin_cloud("old".into());
        activate(dir, &b).unwrap();
        refused();
        begin_cloud("old".into());
        set_route(dir, "office").unwrap();
        refused();
        begin_cloud("old".into());
        begin_cloud("new".into());
        cancel_cloud("old");
        refused();
        commit_login(dir, &late, Some("new")).unwrap();
        assert_eq!(
            commit_login(dir, &late, Some("new")).unwrap_err(),
            CANCELLED
        );
    }

    thread_local! {
        static WRITE_LOCKED: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    }

    pub(crate) fn observe_write_lock() {
        WRITE_LOCKED.set(Some(matches!(
            LOCK.try_lock(),
            Err(std::sync::TryLockError::WouldBlock)
        )));
    }

    #[test]
    fn refresh_holds_the_book_lock_through_the_file_write() {
        let sandbox = sandbox("refresh-write-lock");
        let dir = &sandbox.dir;
        let a = cloud("https://a.example", "initial");
        let id = remember(dir, &a).unwrap();
        let (_, saved, owner) = dial_login(dir).unwrap();
        WRITE_LOCKED.take();

        // 负对照：读锁随 saved_login 返回而释放，直接写回同一份测试数据。
        let current = saved_login(dir, &id, &owner).unwrap();
        secrets::save(dir, Slot::Connection(&id), &current).unwrap();
        assert_eq!(WRITE_LOCKED.take(), Some(false));

        let next = cloud(&a.server_url, "rotated");
        store_refreshed(dir, &id, &owner, &saved, &next).unwrap();
        assert_eq!(WRITE_LOCKED.take(), Some(true));
        assert!(dial_login(dir).unwrap().1.access_token == next.access_token);
        let expired = Login {
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            ..next.clone()
        };
        store_refreshed(dir, &id, &owner, &next, &expired).unwrap();
        assert_eq!(WRITE_LOCKED.take(), Some(true));
        assert!(!active_login(dir).unwrap().unwrap().1.unwrap().has_session());
    }

    #[test]
    fn a_single_inflight_owner_survives_dialing_b_and_returning_to_a() {
        let sandbox = sandbox("one-owner");
        let dir = &sandbox.dir;
        let a = cloud("https://a.example", "initial");
        let id = remember(dir, &a).unwrap();
        let (_, saved, owner) = dial_login(dir).unwrap();
        let b = remember(dir, &cloud("https://b.example", "other")).unwrap();
        assert_eq!(dial_login(dir).unwrap().0, b);
        activate(dir, &id).unwrap();
        let (_, _, resumed) = dial_login(dir).unwrap();
        let next = cloud(&a.server_url, "rotated");
        store_refreshed(dir, &id, &owner, &saved, &next).unwrap();
        assert!(saved_login(dir, &id, &resumed).unwrap().access_token == next.access_token);
        assert!(dial_login(dir).unwrap().1.access_token == next.access_token);
    }

    #[test]
    fn refresh_requires_the_original_sign_in_and_token_pair() {
        let sandbox = sandbox("refresh-ownership");
        let dir = &sandbox.dir;
        let original = cloud("https://a.example", "original");
        let rotated = cloud(&original.server_url, "rotated");
        let id = remember(dir, &original).unwrap();
        let (_, saved, owner) = dial_login(dir).unwrap();
        let store =
            |expected: &Login, next: &Login| store_refreshed(dir, &id, &owner, expected, next);
        let expired = Login {
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            ..original.clone()
        };
        let mut mismatch = saved.clone();
        mismatch.access_token.clone_from(&rotated.access_token);
        assert_eq!(store(&mismatch, &expired).unwrap_err(), CANCELLED);
        mismatch = saved.clone();
        mismatch.refresh_token.clone_from(&rotated.refresh_token);
        assert_eq!(store(&mismatch, &expired).unwrap_err(), CANCELLED);
        store(&saved, &rotated).unwrap();
        assert_eq!(store(&saved, &expired).unwrap_err(), CANCELLED);
        assert!(dial_login(dir).unwrap().1.access_token == rotated.access_token);

        // Even a reissued token pair belongs to a different sign-in.
        assert_eq!(remember(dir, &original).unwrap(), id);
        for next in [&rotated, &expired] {
            assert_eq!(store(&saved, next).unwrap_err(), CANCELLED);
            let login = active_login(dir).unwrap().unwrap().1.unwrap();
            assert!(login.access_token == original.access_token);
            assert!(login.refresh_token == original.refresh_token);
        }
        let (_, _, current) = dial_login(dir).unwrap();
        disconnect(dir, &id).unwrap();
        assert!(store_refreshed(dir, &id, &current, &saved, &rotated).is_err());
        assert!(secrets::load(dir, Slot::Connection(&id)).unwrap().is_none());
        remember(dir, &original).unwrap();
        let (_, _, current) = dial_login(dir).unwrap();
        remove(dir, &id).unwrap();
        assert!(store_refreshed(dir, &id, &current, &saved, &rotated).is_err());
        assert!(secrets::load(dir, Slot::Connection(&id)).unwrap().is_none());
    }

    #[test]
    fn fresh_install_starts_with_no_connection() {
        let sandbox = sandbox("fresh");
        let book = open(&sandbox.dir).unwrap();
        assert!(book.connections.is_empty());
        assert!(book.active.is_none());
        assert!(active_login(&sandbox.dir).unwrap().is_none());
        assert!(!book_path(&sandbox.dir).exists());
    }

    #[test]
    fn password_login_migrates_into_padrao_and_old_entry_goes() {
        let sandbox = sandbox("migrate-password");
        let old = password("https://hermes.example", "ada", "s3cret");
        secrets::save(&sandbox.dir, Slot::Legacy, &old).unwrap();

        let book = open(&sandbox.dir).unwrap();
        assert_eq!(book.connections.len(), 1);
        let only = &book.connections[0];
        assert_eq!(only.name, "Padrão");
        assert_eq!(only.auth, "password");
        assert_eq!(only.username, "ada");
        assert_eq!(only.color, PALETTE[0]);
        assert_eq!(book.active.as_deref(), Some(only.id.as_str()));

        let (active, login) = active_login(&sandbox.dir).unwrap().unwrap();
        assert_eq!(active.id, only.id);
        assert_eq!(login.unwrap().password, "s3cret");
        assert!(secrets::load(&sandbox.dir, Slot::Legacy).unwrap().is_none());
    }

    #[test]
    fn cloud_login_migrates_with_its_tokens() {
        let sandbox = sandbox("migrate-cloud");
        secrets::save(
            &sandbox.dir,
            Slot::Legacy,
            &cloud("https://cloud.example", "tok"),
        )
        .unwrap();

        let (active, login) = active_login(&sandbox.dir).unwrap().unwrap();
        assert_eq!(active.auth, "oauth");
        let login = login.unwrap();
        assert!(login.is_oauth());
        assert_eq!(login.access_token, "tok");
        assert_eq!(login.refresh_token, "tok-refresh");
    }

    #[test]
    fn migration_runs_once() {
        let sandbox = sandbox("migrate-once");
        secrets::save(
            &sandbox.dir,
            Slot::Legacy,
            &password("https://a.example", "ada", "one"),
        )
        .unwrap();
        let first = open(&sandbox.dir).unwrap();
        // An old entry that shows up again (e.g. restored backup) is ignored.
        secrets::save(
            &sandbox.dir,
            Slot::Legacy,
            &password("https://b.example", "bob", "two"),
        )
        .unwrap();
        let second = open(&sandbox.dir).unwrap();
        assert_eq!(first, second);
        assert_eq!(second.connections.len(), 1);
    }

    #[test]
    fn migration_keeps_the_old_entry_when_the_book_cannot_be_written() {
        let sandbox = sandbox("migrate-fail");
        let old = password("https://hermes.example", "ada", "s3cret");
        secrets::save(&sandbox.dir, Slot::Legacy, &old).unwrap();
        // A directory where the temporary book should go makes the write fail.
        fs::create_dir_all(sandbox.dir.join(format!("{FILE_NAME}.tmp"))).unwrap();
        assert!(open(&sandbox.dir).is_err());
        assert!(!book_path(&sandbox.dir).exists());
        let still = secrets::load(&sandbox.dir, Slot::Legacy).unwrap().unwrap();
        assert_eq!(still.password, "s3cret");
    }

    #[test]
    fn remember_updates_a_matching_connection_and_adds_new_ones() {
        let sandbox = sandbox("remember");
        let first = remember(
            &sandbox.dir,
            &password("https://hermes.example", "ada", "one"),
        )
        .unwrap();
        let again = remember(
            &sandbox.dir,
            &password("https://hermes.example", "ada", "two"),
        )
        .unwrap();
        assert_eq!(first, again);
        let other_user = remember(
            &sandbox.dir,
            &password("https://hermes.example", "bob", "x"),
        )
        .unwrap();
        let cloud_id = remember(&sandbox.dir, &cloud("https://hermes.example", "tok")).unwrap();
        assert_ne!(first, other_user);
        assert_ne!(first, cloud_id);

        let book = open(&sandbox.dir).unwrap();
        assert_eq!(book.connections.len(), 3);
        assert_eq!(book.active.as_deref(), Some(cloud_id.as_str()));
        let names: Vec<_> = book
            .connections
            .iter()
            .map(|item| item.name.as_str())
            .collect();
        assert_eq!(names, ["hermes", "hermes 2", "hermes 3"]);
        let colors: Vec<_> = book
            .connections
            .iter()
            .map(|item| item.color.as_str())
            .collect();
        assert_eq!(colors, [PALETTE[0], PALETTE[1], PALETTE[2]]);
        let stored = secrets::load(&sandbox.dir, Slot::Connection(&first))
            .unwrap()
            .unwrap();
        assert_eq!(stored.password, "two");
    }

    #[test]
    fn book_never_holds_secrets() {
        let sandbox = sandbox("no-secrets");
        remember(
            &sandbox.dir,
            &password("https://hermes.example", "ada", "pw-value"),
        )
        .unwrap();
        remember(&sandbox.dir, &cloud("https://cloud.example", "token-value")).unwrap();
        let text = fs::read_to_string(book_path(&sandbox.dir)).unwrap();
        assert!(!text.contains("pw-value"));
        assert!(!text.contains("token-value"));
    }

    #[test]
    fn forget_active_keeps_the_connection_but_drops_its_secret() {
        let sandbox = sandbox("forget");
        let id = remember(
            &sandbox.dir,
            &password("https://hermes.example", "ada", "pw"),
        )
        .unwrap();
        forget_active(&sandbox.dir).unwrap();
        let (active, login) = active_login(&sandbox.dir).unwrap().unwrap();
        assert_eq!(active.id, id);
        assert!(login.is_none());
    }

    #[test]
    fn activate_update_and_remove() {
        let sandbox = sandbox("manage");
        let a = remember(&sandbox.dir, &password("https://a.example", "ada", "pa")).unwrap();
        let b = remember(&sandbox.dir, &password("https://b.example", "bob", "pb")).unwrap();
        activate(&sandbox.dir, &a).unwrap();
        assert_eq!(
            open(&sandbox.dir).unwrap().active.as_deref(),
            Some(a.as_str())
        );

        update(&sandbox.dir, &b, "  Cliente  ", PALETTE[4]).unwrap();
        update(&sandbox.dir, &a, "cliente", PALETTE[4]).unwrap();
        let book = open(&sandbox.dir).unwrap();
        let names: Vec<_> = book
            .connections
            .iter()
            .map(|item| item.name.as_str())
            .collect();
        assert_eq!(names, ["cliente 2", "Cliente"]);
        assert!(update(&sandbox.dir, &a, "   ", PALETTE[0]).is_err());
        assert!(update(&sandbox.dir, &a, "ok", "#000000").is_err());

        remove(&sandbox.dir, &a).unwrap();
        let book = open(&sandbox.dir).unwrap();
        assert_eq!(book.connections.len(), 1);
        assert!(book.active.is_none());
        assert!(secrets::load(&sandbox.dir, Slot::Connection(&a))
            .unwrap()
            .is_none());
        assert!(secrets::load(&sandbox.dir, Slot::Connection(&b))
            .unwrap()
            .is_some());
        assert!(activate(&sandbox.dir, &a).is_err());
        assert!(remove(&sandbox.dir, &a).is_err());
    }

    #[test]
    fn route_is_kept_per_connection_and_defaults_to_the_host() {
        let sandbox = sandbox("route");
        let a = remember(&sandbox.dir, &password("https://a.example", "ada", "pa")).unwrap();
        assert_eq!(open(&sandbox.dir).unwrap().active().unwrap().route, "");
        set_route(&sandbox.dir, "homelab").unwrap();
        let b = remember(&sandbox.dir, &password("https://b.example", "bob", "pb")).unwrap();
        assert_eq!(open(&sandbox.dir).unwrap().active().unwrap().route, "");
        activate(&sandbox.dir, &a).unwrap();
        assert_eq!(
            open(&sandbox.dir).unwrap().active().unwrap().route,
            "homelab"
        );
        // Signing in again to the same host keeps the gateway picked there.
        remember(&sandbox.dir, &password("https://a.example", "ada", "pa2")).unwrap();
        assert_eq!(
            open(&sandbox.dir).unwrap().active().unwrap().route,
            "homelab"
        );
        set_route(&sandbox.dir, "").unwrap();
        assert_eq!(open(&sandbox.dir).unwrap().active().unwrap().route, "");
        assert!(set_route(&sandbox.dir, "a/b").is_err());
        let _ = b;
    }

    #[test]
    fn disconnecting_one_connection_keeps_it_and_the_others() {
        let sandbox = sandbox("disconnect");
        let a = remember(&sandbox.dir, &password("https://a.example", "ada", "pa")).unwrap();
        let b = remember(&sandbox.dir, &password("https://b.example", "bob", "pb")).unwrap();
        // A new host made a second connection; the first one kept its secret.
        assert_ne!(a, b);
        assert!(secrets::load(&sandbox.dir, Slot::Connection(&a))
            .unwrap()
            .is_some());

        disconnect(&sandbox.dir, &a).unwrap();
        let book = open(&sandbox.dir).unwrap();
        assert_eq!(book.connections.len(), 2);
        assert_eq!(book.active.as_deref(), Some(b.as_str()));
        assert!(book.connections.iter().any(|c| c.id == a && c.signed_out));
        assert!(book.connections.iter().any(|c| c.id == b && !c.signed_out));
        assert!(secrets::load(&sandbox.dir, Slot::Connection(&a))
            .unwrap()
            .is_none());
        assert!(secrets::load(&sandbox.dir, Slot::Connection(&b))
            .unwrap()
            .is_some());

        // Signing in again clears the mark.
        remember(&sandbox.dir, &password("https://a.example", "ada", "pa2")).unwrap();
        let book = open(&sandbox.dir).unwrap();
        assert!(book.connections.iter().all(|c| !c.signed_out));
        assert!(disconnect(&sandbox.dir, "missing").is_err());

        forget_active(&sandbox.dir).unwrap();
        assert!(open(&sandbox.dir).unwrap().active().unwrap().signed_out);
    }

    #[test]
    fn slot_ids_cannot_escape_the_credentials_folder() {
        let sandbox = sandbox("ids");
        let login = password("https://a.example", "ada", "pa");
        assert!(secrets::save(&sandbox.dir, Slot::Connection("../x"), &login).is_err());
        assert!(secrets::load(&sandbox.dir, Slot::Connection("a/b")).is_err());
        assert!(secrets::clear(&sandbox.dir, Slot::Connection("")).is_err());
    }
}
