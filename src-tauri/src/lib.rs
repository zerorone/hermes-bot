mod connections;
mod debug_log;
mod gateway;
mod headers;
mod keep_alive;
mod native_oauth;
mod preview_server;
mod secrets;
mod voice;

#[cfg(target_os = "android")]
mod android_keystore;

#[cfg(desktop)]
mod smoke;
#[cfg(desktop)]
mod tray;
#[cfg(desktop)]
mod updater;

use std::path::PathBuf;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use debug_log::DebugLog;
use gateway::{Event, Gateway};
use secrets::{normalize_server, Login};

struct AppState {
    dir: PathBuf,
    gateway: Gateway,
    debug: Arc<DebugLog>,
}

#[derive(Serialize)]
struct CredentialStatus {
    server_url: String,
    username: String,
    has_password: bool,
    /// `"password"` or `"oauth"`.
    auth: String,
    has_session: bool,
    /// Active saved connection; empty when none. The webview scopes its
    /// per-gateway preferences by this id.
    connection_id: String,
    /// Gateway on the host the socket opens: an id from the host's list, or
    /// empty for the host's own gateway.
    route: String,
    /// Name and color of the active saved connection; empty when none.
    name: String,
    color: String,
}

#[derive(Serialize)]
struct DebugStatus {
    enabled: bool,
    path: String,
}

#[tauri::command]
fn credentials_status(state: State<'_, AppState>) -> Result<CredentialStatus, String> {
    match connections::active_login(&state.dir)? {
        Some((connection, Some(login))) => Ok(status_of(&login, connection)),
        // Signed out of a saved connection: keep its address and user so the
        // form starts there, without a secret.
        Some((connection, None)) => Ok(CredentialStatus {
            server_url: connection.server_url,
            username: connection.username,
            has_password: false,
            auth: connection.auth,
            has_session: false,
            connection_id: connection.id,
            route: connection.route,
            name: connection.name,
            color: connection.color,
        }),
        // No saved login. Leave the address blank so the sign-in field asks
        // for one. The example URL is placeholder text in the webview, not a
        // host this process will open. A saved login is returned unchanged.
        None => Ok(CredentialStatus {
            server_url: String::new(),
            username: String::new(),
            has_password: false,
            auth: "password".into(),
            has_session: false,
            connection_id: String::new(),
            route: String::new(),
            name: String::new(),
            color: String::new(),
        }),
    }
}

fn status_of(login: &Login, connection: connections::Connection) -> CredentialStatus {
    CredentialStatus {
        server_url: login.server_url.clone(),
        username: login.username.clone(),
        has_password: !login.is_oauth() && !login.password.is_empty(),
        auth: if login.is_oauth() {
            "oauth".into()
        } else {
            "password".into()
        },
        has_session: login.has_session(),
        connection_id: connection.id,
        route: connection.route,
        name: connection.name,
        color: connection.color,
    }
}

/// Save a password sign-in into the matching saved connection (or a new one)
/// and make it active. Returns the connection id.
#[tauri::command]
fn credentials_save(
    state: State<'_, AppState>,
    server_url: String,
    username: String,
    password: String,
) -> Result<String, String> {
    let login = Login {
        server_url: normalize_server(&server_url)?,
        username: username.trim().to_string(),
        password,
        ..Login::default()
    };
    if login.username.is_empty() || login.password.is_empty() {
        return Err("invalid_credentials|Username and password are required".into());
    }
    connections::remember(&state.dir, &login)
}

/// Sign out of the active connection. The connection stays saved.
#[tauri::command]
async fn credentials_clear(state: State<'_, AppState>) -> Result<(), String> {
    state.gateway.logout().await
}

#[derive(Serialize)]
struct ConnectionList {
    active: String,
    connections: Vec<connections::Connection>,
    palette: Vec<&'static str>,
    /// Connections whose sign-in is in the private fallback file because the
    /// system keychain would not keep it. Settings warns about each.
    file_fallback: Vec<String>,
}

/// Saved connections, without secrets.
#[tauri::command]
fn connections_list(state: State<'_, AppState>) -> Result<ConnectionList, String> {
    let book = connections::open(&state.dir)?;
    let file_fallback = book
        .connections
        .iter()
        .filter(|item| secrets::in_fallback_file(&state.dir, &item.id))
        .map(|item| item.id.clone())
        .collect();
    Ok(ConnectionList {
        active: book.active.unwrap_or_default(),
        connections: book.connections,
        palette: connections::PALETTE.to_vec(),
        file_fallback,
    })
}

/// Make a saved connection the active one. The socket is not touched here:
/// the webview disconnects first and calls `gateway_connect` after.
#[tauri::command]
fn connections_activate(state: State<'_, AppState>, id: String) -> Result<(), String> {
    connections::activate(&state.dir, &id)
}

/// The gateways saved on the signed-in Hermes host, as Desktop and the
/// Webapp list them. Secrets never come back from the host.
#[tauri::command]
async fn host_gateways(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    state.gateway.host_gateways().await
}

/// Choose which of the host's gateways to open next (empty = the host's own).
/// The webview disconnects first and calls `gateway_connect` after.
#[tauri::command]
fn gateway_select(state: State<'_, AppState>, route: String) -> Result<(), String> {
    connections::set_route(&state.dir, &route)
}

#[tauri::command]
fn connections_update(
    state: State<'_, AppState>,
    id: String,
    name: String,
    color: String,
) -> Result<(), String> {
    connections::update(&state.dir, &id, &name, &color)
}

/// Forget a saved connection's secret and keep it in the list. The webview
/// closes the socket first when it is the active one.
#[tauri::command]
fn connections_disconnect(state: State<'_, AppState>, id: String) -> Result<(), String> {
    connections::disconnect(&state.dir, &id)
}

#[tauri::command]
fn connections_remove(state: State<'_, AppState>, id: String) -> Result<(), String> {
    connections::remove(&state.dir, &id)
}

#[derive(Serialize)]
struct CloudSignIn {
    server_url: String,
    connection_id: String,
}

// Reserve the attempt before the async browser command can be delayed by the runtime.
#[tauri::command]
fn begin_cloud_login(login_id: String) {
    connections::begin_cloud(login_id);
}

#[tauri::command]
fn cancel_cloud_login(login_id: String) {
    connections::cancel_cloud(&login_id);
}

/// Open the system browser and finish native PKCE against the pasted dashboard.
/// Tokens land in the same secret store as a password. The socket is not opened here.
#[tauri::command]
async fn cloud_sign_in(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
    login_id: String,
) -> Result<CloudSignIn, String> {
    let server_url = normalize_server(&server_url)?;
    let dir = state.dir.clone();
    let tokens = native_oauth::sign_in(&server_url, |url| {
        let app = app.clone();
        async move {
            use tauri_plugin_opener::OpenerExt;
            app.opener()
                .open_url(url, None::<&str>)
                .map_err(|error| format!("browser|{error}"))
        }
    })
    .await?;
    let login = tokens.into_login(server_url);
    let saved = login.server_url.clone();
    let connection_id = connections::commit_login(&dir, &login, Some(&login_id))?;
    Ok(CloudSignIn {
        server_url: saved,
        connection_id,
    })
}

#[tauri::command]
fn debug_status(state: State<'_, AppState>) -> DebugStatus {
    DebugStatus {
        enabled: state.debug.enabled(),
        path: state.debug.path(),
    }
}

#[tauri::command]
fn debug_set(state: State<'_, AppState>, enabled: bool) -> Result<DebugStatus, String> {
    state.debug.set_enabled(enabled)?;
    Ok(DebugStatus {
        enabled: state.debug.enabled(),
        path: state.debug.path(),
    })
}

// smoke 沿用无参命令和原事件名，应用监听仅接收本次拨号的事件。
fn gateway_events(socket_id: Option<&str>) -> Result<(String, String), String> {
    let suffix = match socket_id {
        None => String::new(),
        Some(id) if id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') => {
            format!("/{id}")
        }
        Some(_) => return Err("invalid_connection|Invalid socket id".into()),
    };
    Ok((
        format!("gateway://frame{suffix}"),
        format!("gateway://state{suffix}"),
    ))
}

fn gateway_event(event: Event<'_>, names: &(String, String), emit: impl FnOnce(&str, &str)) {
    match event {
        Event::Frame(text) => emit(&names.0, text),
        Event::State(status) => emit(&names.1, status),
        Event::KeepAlive(on) => {
            let result = if on {
                keep_alive::start()
            } else {
                keep_alive::stop()
            };
            if let Err(error) = result {
                eprintln!("hermes-bot keep-alive: {error}");
            }
        }
    }
}

#[tauri::command]
async fn gateway_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    socket_id: Option<String>,
) -> Result<(), String> {
    let names = gateway_events(socket_id.as_deref())?;
    state
        .gateway
        .connect(socket_id, move |event| {
            gateway_event(event, &names, |name, payload| {
                let _ = app.emit(name, payload);
            });
        })
        .await
}

#[tauri::command]
async fn gateway_disconnect(
    state: State<'_, AppState>,
    socket_id: Option<String>,
) -> Result<(), String> {
    state.gateway.disconnect(socket_id.as_deref()).await;
    Ok(())
}

#[tauri::command]
async fn gateway_send(
    state: State<'_, AppState>,
    socket_id: Option<String>,
    frame: String,
) -> Result<(), String> {
    state.gateway.send(socket_id.as_deref(), frame).await
}

#[tauri::command]
async fn profile_rename(
    state: State<'_, AppState>,
    name: String,
    new_name: String,
) -> Result<serde_json::Value, String> {
    state.gateway.rename_profile(&name, &new_name).await
}

#[tauri::command]
async fn gateway_fetch_file(
    state: State<'_, AppState>,
    path: String,
    profile: String,
) -> Result<serde_json::Value, String> {
    state.gateway.fetch_file(&path, &profile).await
}

#[tauri::command]
async fn gateway_list_cron(
    state: State<'_, AppState>,
    profile: String,
) -> Result<serde_json::Value, String> {
    state.gateway.list_cron(&profile).await
}

#[tauri::command]
async fn gateway_http(
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    state.gateway.http_json(&method, &path, body).await
}

#[tauri::command]
async fn gateway_side_call(
    state: State<'_, AppState>,
    route: String,
    method: String,
    params: serde_json::Value,
) -> Result<serde_json::Value, String> {
    state.gateway.side_call(&route, &method, params).await
}

#[tauri::command]
async fn gateway_upload_file(
    state: State<'_, AppState>,
    profile: String,
    name: String,
    data_base64: String,
) -> Result<serde_json::Value, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.trim())
        .map_err(|error| error.to_string())?;
    state.gateway.upload_file(&profile, &name, &bytes).await
}

#[tauri::command]
async fn gateway_upload_image(
    state: State<'_, AppState>,
    profile: String,
    filename: String,
    data_url: String,
) -> Result<serde_json::Value, String> {
    state
        .gateway
        .upload_image(&profile, &filename, &data_url)
        .await
}

#[derive(Serialize)]
struct PickedFile {
    name: String,
    mime: String,
    size: usize,
    data_base64: String,
}

fn picked_mime(name: &str) -> String {
    let ext = name.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "pdf" => "application/pdf",
        "txt" | "md" => "text/plain",
        _ => "application/octet-stream",
    }
    .to_string()
}

#[tauri::command]
async fn pick_files(images_only: bool) -> Result<Vec<PickedFile>, String> {
    #[cfg(target_os = "android")]
    {
        let _ = images_only;
        return Err("picker|document".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        use base64::Engine;
        let mut dialog = rfd::AsyncFileDialog::new();
        if images_only {
            dialog = dialog.add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "bmp"]);
        }
        let picked = dialog.pick_files().await.unwrap_or_default();
        let mut files = Vec::new();
        for file in picked.into_iter().take(8) {
            let bytes = file.read().await;
            let name = file.file_name();
            let size = bytes.len();
            let data_base64 = if size <= 25 * 1024 * 1024 {
                base64::engine::general_purpose::STANDARD.encode(bytes)
            } else {
                String::new()
            };
            files.push(PickedFile {
                mime: picked_mime(&name),
                name,
                size,
                data_base64,
            });
        }
        Ok(files)
    }
}

#[tauri::command]
async fn pick_folder() -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        return Err("picker|folder".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        let picked = rfd::AsyncFileDialog::new().pick_folder().await;
        Ok(picked
            .map(|file| file.path().display().to_string())
            .unwrap_or_default())
    }
}

#[tauri::command]
async fn save_download(name: String, data_base64: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.trim())
        .map_err(|error| error.to_string())?;
    let safe = std::path::Path::new(&name)
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty() && !value.contains(".."))
        .unwrap_or("hermes-file");
    #[cfg(not(target_os = "android"))]
    {
        let downloads = std::env::var_os("HOME")
            .map(|home| std::path::PathBuf::from(home).join("Downloads"))
            .unwrap_or_else(|| std::path::PathBuf::from("."));
        let picked = rfd::AsyncFileDialog::new()
            .set_file_name(safe)
            .set_directory(&downloads)
            .save_file()
            .await
            .ok_or_else(|| "cancelled".to_string())?;
        std::fs::write(picked.path(), &bytes).map_err(|error| error.to_string())?;
        Ok(picked.path().display().to_string())
    }
    #[cfg(target_os = "android")]
    {
        let mut target = std::path::PathBuf::from("/storage/emulated/0/Download").join(safe);
        if std::fs::write(&target, &bytes).is_err() {
            let fallback = std::env::temp_dir().join(safe);
            std::fs::write(&fallback, &bytes).map_err(|error| error.to_string())?;
            target = fallback;
        }
        Ok(target.display().to_string())
    }
}

/// Store a preview page and return the id it is served under on `hermes-preview:`.
#[tauri::command]
fn preview_put(
    html: String,
    store: State<'_, preview_server::PreviewStore>,
) -> Result<String, String> {
    store.put(html)
}

/// Background the Android task. Desktop has no task to move, so this is a no-op.
/// The page calls it only after the back button finds no open surface.
#[tauri::command]
fn move_task_to_back() -> Result<(), String> {
    #[cfg(target_os = "android")]
    android_move_task_to_back()?;
    Ok(())
}

#[cfg(target_os = "android")]
fn android_move_task_to_back() -> Result<(), String> {
    use jni::{jni_sig, jni_str, JValue};

    with_android_activity(|env, activity| {
        env.call_method(
            activity,
            jni_str!("moveTaskToBack"),
            jni_sig!("(Z)Z"),
            &[JValue::Bool(true)],
        )?;
        Ok(())
    })
    .map_err(|error| error.to_string())
}

/// Attach to the JVM, run `body` with the current activity, then detach.
#[cfg(target_os = "android")]
pub(crate) fn with_android_activity<T>(
    body: impl FnOnce(&mut jni::Env, &jni::objects::JObject) -> jni::errors::Result<T>,
) -> jni::errors::Result<T> {
    use jni::objects::JObject;

    let context = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) };
    vm.attach_current_thread_for_scope(|env| {
        // ndk_context owns the global activity reference for the process.
        let raw = context.context().cast();
        let activity = unsafe { env.as_cast_raw::<JObject>(&raw)? };
        let result = body(env, &activity);
        clear_pending_exception(env);
        result
    })
}

#[cfg(target_os = "android")]
fn clear_pending_exception(env: &jni::Env) {
    if env.exception_check() {
        env.exception_describe();
        env.exception_clear();
    }
}

macro_rules! hermes_handler {
    ($builder:expr $(, $extra:path)*) => {
        $builder.invoke_handler(tauri::generate_handler![
            credentials_status,
            credentials_save,
            credentials_clear,
            connections_list,
            connections_activate,
            connections_update,
            connections_remove,
            connections_disconnect,
            host_gateways,
            gateway_select,
            begin_cloud_login,
            cancel_cloud_login,
            cloud_sign_in,
            debug_status,
            debug_set,
            gateway_connect,
            gateway_disconnect,
            gateway_send,
            profile_rename,
            gateway_fetch_file,
            gateway_list_cron,
            gateway_http,
            gateway_side_call,
            gateway_upload_file,
            gateway_upload_image,
            pick_files,
            pick_folder,
            save_download,
            preview_put,
            move_task_to_back
            $(, $extra)*
        ])
    };
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_crypto();
    // This plugin has to be first. A second process is detected while plugins
    // initialize, in registration order, and exits before the tray is created.
    // On Linux that detection is a name on the session bus.
    let context = tauri::generate_context!();
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        // Hermes Bot does not register a URL scheme, so these arguments are not a deep link.
        tray::on_second_instance(app, &args);
    }));
    // Only a release build carries the updater key (docs/RELEASING.md).
    #[cfg(desktop)]
    let builder = updater::install(builder, context.config());
    let builder = voice::grant_microphone(builder);
    let builder = builder
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(preview_server::PreviewStore::default())
        .register_uri_scheme_protocol(preview_server::SCHEME, |ctx, request| {
            ctx.app_handle()
                .state::<preview_server::PreviewStore>()
                .respond(&request)
        })
        .setup(|app| {
            let dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("hermes-bot"));
            std::fs::create_dir_all(&dir).map_err(|error| format!("locked|{error}"))?;
            let debug = Arc::new(DebugLog::open(&dir));
            app.manage(AppState {
                dir: dir.clone(),
                gateway: Gateway::new(Arc::clone(&debug), dir),
                debug,
            });
            #[cfg(target_os = "linux")]
            voice::enable_capture(app);
            #[cfg(desktop)]
            smoke::arm(app.handle());
            #[cfg(desktop)]
            if let Err(error) = tray::install(app.handle()) {
                eprintln!("hermes-bot tray: {error}");
            }
            Ok(())
        });
    #[cfg(desktop)]
    let builder = builder.on_window_event(tray::on_window_event);
    #[cfg(desktop)]
    let builder = hermes_handler!(
        builder,
        tray::tray_set_menu,
        tray::tray_set_activity,
        smoke::smoke_plan,
        smoke::smoke_finish,
        updater::updater_status,
        updater::updater_restart
    );
    #[cfg(not(desktop))]
    let builder = hermes_handler!(builder);
    builder
        .build(context)
        .expect("hermes-bot failed to start")
        .run(|app, event| {
            #[cfg(desktop)]
            on_desktop_run_event(app, &event);
            #[cfg(not(desktop))]
            let _ = (app, event);
        });
}

#[cfg(desktop)]
fn on_desktop_run_event(app: &tauri::AppHandle, event: &tauri::RunEvent) {
    match event {
        // Quit, and any other exit, drops the icon before the process is gone.
        tauri::RunEvent::Exit => tray::remove(app),
        // Dock click on macOS, after the window was hidden into the tray.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => tray::reveal(app),
        _ => {}
    }
}

#[allow(deprecated)]
fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn http_client_builder() -> Result<reqwest::ClientBuilder, String> {
    // Keep HTTP and WebSocket trust roots identical without an Android JVM verifier.
    install_crypto();
    let provider = rustls::crypto::CryptoProvider::get_default().expect("TLS provider installed");
    let tls = rustls::ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("network|{error}"))?
        .with_root_certificates(rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        })
        .with_no_client_auth();
    Ok(reqwest::Client::builder()
        .tls_backend_preconfigured(tls)
        .redirect(reqwest::redirect::Policy::none()))
}

#[cfg(test)]
mod tests {
    #[test]
    fn ipc_events_follow_the_socket_and_preserve_smoke_names() {
        use super::{gateway_event, gateway_events, Event};
        let id = "12345678-1234-1234-1234-123456789abc";
        for invalid in ["short", &id.replace('-', "/")] {
            assert!(gateway_events(Some(invalid)).is_err());
        }
        let names = gateway_events(Some(id)).unwrap();
        let mut sent = Vec::new();
        for event in [Event::Frame("data"), Event::State("open")] {
            gateway_event(event, &names, |name, value| {
                sent.push((name.to_owned(), value.to_owned()));
            });
        }
        assert_eq!(
            sent,
            [
                (format!("gateway://frame/{id}"), "data".into()),
                (format!("gateway://state/{id}"), "open".into()),
            ]
        );
        assert_eq!(
            gateway_events(None).unwrap(),
            ("gateway://frame".into(), "gateway://state".into())
        );
    }

    #[test]
    fn move_task_to_back_is_a_noop_off_android() {
        assert!(super::move_task_to_back().is_ok());
    }

    /// Desktop has no service to run, and the connection must not fail because of
    /// it: a gateway that opens on a laptop has to behave exactly as before.
    #[test]
    fn keep_alive_is_a_noop_off_android() {
        assert!(crate::keep_alive::start().is_ok());
        assert!(crate::keep_alive::stop().is_ok());
    }
}
