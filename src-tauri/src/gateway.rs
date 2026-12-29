use std::path::PathBuf;
use std::sync::Arc;

use base64::Engine;
use futures_util::{FutureExt, SinkExt, StreamExt};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use crate::connections::{self, LoginLock};
use crate::debug_log::DebugLog;
use crate::headers::{
    auth_headers, native_headers, redact, relay_websocket_request, websocket_request,
    GATEWAY_PROTOCOL,
};
use crate::native_oauth;
use crate::secrets::Login;

const SOCKET_PATH: &str = "/api/webapp/socket-ticket?socket=gateway";
const FALLBACK_PATH: &str = "/api/auth/ws-ticket";
/// One-use ticket that admits a socket on the host's relay to another gateway.
const RELAY_TICKET_PATH: &str = "/api/webapp/socket-ticket?socket=relay";
/// The host's list of saved gateways, shared with Hermes Desktop and the Webapp.
const HOST_GATEWAYS_PATH: &str = "/api/gateway-connections";
/// What `side_call` may ask another gateway: read its bots and lend one to a room.
const SIDE_METHODS: [&str; 3] = ["profiles.list", "groups.capabilities", "groups.peer.invite"];
const SIDE_CALL_ID: &str = "side-1";

const CANCELLED: &str = "cancelled|Gateway connection cancelled";
const DIAL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

pub enum Event<'a> {
    State(&'a str),
    Frame(&'a str),
    KeepAlive(bool),
}

#[derive(Clone)]
struct Session {
    generation: u64,
    connection: String,
    login: Login,
    client: reqwest::Client,
    reauth: LoginLock,
}

impl Session {
    fn new(
        generation: u64,
        connection: String,
        login: Login,
        reauth: LoginLock,
    ) -> Result<Self, String> {
        // 每次登录独占 cookie jar，旧请求的 Set-Cookie 不能覆盖新身份。
        let client = reqwest::Client::builder()
            .cookie_store(!login.is_oauth())
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| format!("network|{error}"))?;
        Ok(Self {
            generation,
            connection,
            reauth,
            login,
            client,
        })
    }

    async fn upgrade(self, ticket: String) -> Result<(Self, Socket, Vec<String>), String> {
        let login = &self.login;
        let url = websocket_url(&login.api_base())?;
        let request = if login.relay.is_empty() {
            websocket_request(&url, &ticket)?
        } else {
            relay_websocket_request(&url, &ticket, &login.server_url)?
        };
        let hidden = vec![
            ticket,
            login.password.clone(),
            login.access_token.clone(),
            login.refresh_token.clone(),
        ];
        let (stream, response) =
            tokio_tungstenite::connect_async(request)
                .await
                .map_err(|error| {
                    let refs = secret_refs(&hidden);
                    let relayed = match &error {
                        tokio_tungstenite::tungstenite::Error::Http(answer)
                            if !login.relay.is_empty() =>
                        {
                            relay_socket_failure(answer.status().as_u16())
                        }
                        _ => None,
                    };
                    relayed
                        .map(str::to_string)
                        .unwrap_or_else(|| format!("network|{}", redact(&error.to_string(), &refs)))
                })?;
        let selected = response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        // The relay accepts with whatever the other gateway chose; a gateway
        // that admits a query ticket may choose none.
        let relayed_plain = !login.relay.is_empty() && selected.is_empty();
        if selected != GATEWAY_PROTOCOL && !relayed_plain {
            let message = "protocol|server did not select hermes-gateway-v1";
            return Err(message.into());
        }

        Ok((self, stream, hidden))
    }
}

struct Link {
    socket_id: Option<String>,
    emit: Box<dyn Fn(Event<'_>) + Send + Sync>,
    worker: JoinHandle<()>,
    outbound: Option<mpsc::UnboundedSender<String>>,
}

#[derive(Default)]
struct State {
    generation: u64,
    link: Option<Link>,
    session: Option<Session>,
}

impl State {
    fn current(&self, generation: u64) -> Option<&Link> {
        self.link.as_ref().filter(|_| self.generation == generation)
    }

    fn open(&mut self, session: Session, tx: mpsc::UnboundedSender<String>) -> bool {
        let Some(link) = self
            .link
            .as_mut()
            .filter(|_| self.generation == session.generation)
        else {
            return false;
        };
        self.session = Some(session);
        link.outbound = Some(tx);
        (link.emit)(Event::KeepAlive(true));
        (link.emit)(Event::State("open"));
        true
    }

    fn frame(&self, generation: u64, text: &str) -> bool {
        let Some(link) = self.current(generation) else {
            return false;
        };
        (link.emit)(Event::Frame(text));
        true
    }

    fn finish(&mut self, generation: u64, status: &str) {
        if self.generation == generation {
            self.release(Some(status));
        }
    }

    fn release(&mut self, status: Option<&str>) -> Option<JoinHandle<()>> {
        let link = self.link.take()?;
        if status.is_none() {
            // 中止整个任务，连同尚未完成的升级、阻塞写和队列一并丢弃。
            link.worker.abort();
        }
        // 中继不可用时，登录页仍需用宿主的 HTTP 会话列出可返回的网关。
        if self
            .session
            .as_ref()
            .is_some_and(|s| s.login.relay.is_empty())
        {
            self.session = None;
        }
        if link.outbound.is_some() {
            (link.emit)(Event::KeepAlive(false));
        }
        if let Some(status) = status {
            (link.emit)(Event::State(status));
        }
        Some(link.worker)
    }
}

#[derive(Clone)]
pub struct Gateway {
    state: Arc<Mutex<State>>,
    secrets_dir: PathBuf,
    debug: Arc<DebugLog>,
}

type Socket = WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

impl Gateway {
    pub fn new(debug: Arc<DebugLog>, secrets_dir: PathBuf) -> Self {
        Self {
            state: Arc::default(),
            secrets_dir,
            debug,
        }
    }

    pub async fn connect(
        &self,
        socket_id: Option<String>,
        emit: impl Fn(Event<'_>) + Send + Sync + 'static,
    ) -> Result<(), String> {
        let (ready, result) = oneshot::channel();
        let mut state = self.state.lock().await;
        let old = state.release(None);
        state.session = None;
        state.generation += 1;
        let generation = state.generation;
        emit(Event::State("connecting"));
        let gateway = self.clone();
        let worker = tokio::spawn(async move {
            if let Some(old) = old {
                let _ = old.await;
            }
            gateway.run(generation, ready).await;
        });
        state.link = Some(Link {
            socket_id,
            emit: Box::new(emit),
            worker,
            outbound: None,
        });
        drop(state);
        result.await.unwrap_or_else(|_| Err(CANCELLED.into()))
    }

    async fn run(&self, generation: u64, ready: oneshot::Sender<Result<(), String>>) {
        let dial = tokio::time::timeout(DIAL_TIMEOUT, self.dial(generation))
            .await
            .unwrap_or_else(|_| Err("timeout|Gateway handshake timed out".into()));
        let (session, stream, hidden) = match dial {
            Ok(opened) => opened,
            Err(error) => {
                let mut state = self.state.lock().await;
                if state.current(generation).is_some() {
                    state.finish(generation, &format!("error:{error}"));
                    let _ = ready.send(Err(error));
                }
                return;
            }
        };
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let mut state = self.state.lock().await;
            if !state.open(session, tx) {
                return;
            }
            if ready.send(Ok(())).is_err() {
                state.finish(generation, "closed");
                return;
            }
        }
        self.pump(generation, stream, rx, hidden).await;
        self.state.lock().await.finish(generation, "closed");
    }

    async fn dial(&self, generation: u64) -> Result<(Session, Socket, Vec<String>), String> {
        install_crypto();
        let mut session = self.dial_session(generation).await?;
        if !session.login.is_oauth()
            || native_oauth::needs_refresh(session.login.expires_at, native_oauth::unix_now())
        {
            session.login = self.authenticate(&session).await?;
        }
        if !session.login.relay.is_empty() {
            let mut state = self.state.lock().await;
            if state.current(generation).is_none() {
                return Err(CANCELLED.into());
            }
            state.session = Some(session.clone());
        }
        let ticket = match mint_ticket(&session.client, &session.login).await {
            Err(error) if error.starts_with("unauthorized|") => {
                session.login = self.authenticate(&session).await?;
                mint_ticket(&session.client, &session.login).await?
            }
            other => other?,
        };
        session.upgrade(ticket).await
    }

    async fn dial_session(&self, generation: u64) -> Result<Session, String> {
        let dir = self.secrets_dir.clone();
        let (id, login, reauth) =
            tokio::task::spawn_blocking(move || connections::dial_login(&dir))
                .await
                .map_err(|_| "locked|Could not read saved sign-in".to_string())??;
        Session::new(generation, id, login, reauth)
    }

    async fn pump(
        &self,
        generation: u64,
        stream: Socket,
        mut rx: mpsc::UnboundedReceiver<String>,
        hidden: Vec<String>,
    ) {
        let (mut write, mut read) = stream.split();
        let debug = &self.debug;
        debug.record("ws open");
        loop {
            let text = tokio::select! {
                outgoing = rx.recv() => {
                    let Some(frame) = outgoing else { break };
                    if self.state.lock().await.current(generation).is_none() {
                        break;
                    }
                    debug.record_out(&frame);
                    if write.send(Message::Text(frame.into())).await.is_err() {
                        debug.record("ws write_error");
                        break;
                    }
                    continue;
                }
                incoming = read.next() => match incoming {
                    Some(Ok(Message::Text(text))) => text.to_string(),
                    Some(Ok(Message::Binary(bytes))) => {
                        let Ok(text) = String::from_utf8(bytes.to_vec()) else { continue };
                        text
                    }
                    Some(Ok(Message::Ping(payload))) => {
                        if write.send(Message::Pong(payload)).await.is_err() {
                            debug.record("ws pong_error");
                            break;
                        }
                        continue;
                    }
                    Some(Ok(Message::Close(frame))) => {
                        debug.record(&format!("ws close_frame code={:?}", frame.as_ref().map(|item| item.code)));
                        break;
                    }
                    Some(Ok(_)) => continue,
                    Some(Err(error)) => {
                        debug.record(&format!("ws read_error={}", redact(&error.to_string(), &secret_refs(&hidden))));
                        break;
                    }
                    None => {
                        debug.record("ws read_end");
                        break;
                    }
                }
            };
            if !self.state.lock().await.frame(generation, &text) {
                break;
            }
            debug.record_in(&text);
        }
    }

    pub async fn disconnect(&self, socket_id: Option<&str>) {
        let mut state = self.state.lock().await;
        let Some(link) = state.link.as_ref() else {
            return;
        };
        if link.socket_id.as_deref() != socket_id {
            return;
        }
        let old = state.release(None);
        drop(state);
        if let Some(old) = old {
            let _ = old.await;
        }
    }

    pub async fn logout(&self) -> Result<(), String> {
        let mut state = self.state.lock().await;
        let old = state.release(None);
        state.session = None;
        let result = crate::connections::forget_active(&self.secrets_dir);
        drop(state);
        if let Some(old) = old {
            let _ = old.await;
        }
        result
    }

    /// `PATCH /api/profiles/{name}` with the cookie jar from login. Retries once after 401.
    pub async fn rename_profile(
        &self,
        name: &str,
        new_name: &str,
    ) -> Result<serde_json::Value, String> {
        let session = self.signed_in().await?;
        let client = &session.client;
        let response = patch_profile(client, &session.login, name, new_name).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                async move { patch_profile(&client, &fresh, name, new_name).await }
            })
            .await?;
        let status = response.status().as_u16();
        let body: serde_json::Value = response
            .json()
            .await
            .unwrap_or_else(|_| serde_json::json!({}));
        if (200..300).contains(&status) {
            return Ok(body);
        }
        Err(http_failure(status, &body))
    }

    /// `GET /api/files/download` through the same cookie jar. The gateway still decides if the path is readable.
    pub async fn fetch_file(&self, path: &str, profile: &str) -> Result<serde_json::Value, String> {
        if path.is_empty()
            || path.contains('\0')
            || path.split(['/', '\\']).any(|part| part == "..")
        {
            return Err("invalid_path|Refused path".into());
        }
        let session = self.signed_in().await?;
        let Session { client, login, .. } = &session;
        let response = download_file(client, login, path, profile).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                let path = path.to_string();
                let profile = profile.to_string();
                async move { download_file(&client, &fresh, &path, &profile).await }
            })
            .await?;
        let status = response.status().as_u16();
        let mime = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("application/octet-stream")
            .to_string();
        let name = response
            .headers()
            .get(reqwest::header::CONTENT_DISPOSITION)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split("filename=").nth(1))
            .map(|value| value.trim_matches('"').to_string())
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| {
                path.rsplit(['/', '\\'])
                    .next()
                    .unwrap_or("file")
                    .to_string()
            });
        let bytes = response
            .bytes()
            .await
            .map_err(|error| format!("network|{error}"))?;
        if !(200..300).contains(&status) {
            let detail = String::from_utf8_lossy(&bytes);
            return Err(format!("http|HTTP {status}: {detail}"));
        }
        if bytes.len() > 20 * 1024 * 1024 {
            return Err("too_large|File is larger than 20 MB".into());
        }
        Ok(serde_json::json!({
            "name": name,
            "mime": mime,
            "size": bytes.len(),
            "data_base64": base64::engine::general_purpose::STANDARD.encode(bytes),
        }))
    }

    /// `GET /api/cron/jobs?profile=` through the cookie jar. Raw jobs include `live_execution`.
    pub async fn list_cron(&self, profile: &str) -> Result<serde_json::Value, String> {
        refuse_profile(profile)?;
        let session = self.signed_in().await?;
        let client = &session.client;
        let response = get_cron(client, &session.login, profile).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                async move { get_cron(&client, &fresh, profile).await }
            })
            .await?;
        json_body(response).await
    }

    /// Cookie-jar request for an allowlisted `/api/` path. No `Origin` header.
    pub async fn http_json(
        &self,
        method: &str,
        path: &str,
        body: Option<serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        let (verb, path) = allowed_api_path(method, path)?;
        let session = self.signed_in().await?;
        let client = &session.client;
        let response = send_api(client, &session.login, verb.clone(), &path, body.clone()).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                let verb = verb.clone();
                let path = path.clone();
                let body = body.clone();
                async move { send_api(&client, &fresh, verb, &path, body).await }
            })
            .await?;
        json_body(response).await
    }

    /// One JSON-RPC call on another gateway of the signed-in host, over a socket
    /// of its own that closes with the answer. The app's socket stays where it is.
    /// Only the calls a room needs to seat a bot of that gateway are allowed:
    /// this is not a second session.
    pub async fn side_call(
        &self,
        route: &str,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        if !SIDE_METHODS.contains(&method) {
            return Err("invalid_method|This call is not allowed on another gateway".into());
        }
        install_crypto();
        let session = self.signed_in().await?;
        let client = &session.client;
        let mut login = session.login.clone();
        login.relay = route.to_string();
        let ticket = match mint_ticket(client, &login).await {
            Ok(ticket) => ticket,
            Err(error) if error.starts_with("unauthorized|") => {
                login = self.reauthenticate(&session).await?;
                login.relay = route.to_string();
                mint_ticket(client, &login).await?
            }
            Err(error) => return Err(error),
        };
        let url = websocket_url(&login.api_base())?;
        let request = if login.relay.is_empty() {
            websocket_request(&url, &ticket)?
        } else {
            relay_websocket_request(&url, &ticket, &login.server_url)?
        };
        let hidden = vec![
            ticket.clone(),
            login.password.clone(),
            login.access_token.clone(),
            login.refresh_token.clone(),
        ];
        let relayed = !login.relay.is_empty();
        let exchange = async {
            let (mut stream, _) =
                tokio_tungstenite::connect_async(request)
                    .await
                    .map_err(|error| {
                        let refs = secret_refs(&hidden);
                        let refused = match &error {
                            tokio_tungstenite::tungstenite::Error::Http(answer) if relayed => {
                                relay_socket_failure(answer.status().as_u16())
                            }
                            _ => None,
                        };
                        refused.map(str::to_string).unwrap_or_else(|| {
                            format!("network|{}", redact(&error.to_string(), &refs))
                        })
                    })?;
            let mut sent = false;
            while let Some(incoming) = stream.next().await {
                let text = match incoming {
                    Ok(Message::Text(text)) => text.to_string(),
                    Ok(Message::Binary(bytes)) => String::from_utf8_lossy(&bytes).to_string(),
                    Ok(Message::Ping(payload)) => {
                        let _ = stream.send(Message::Pong(payload)).await;
                        continue;
                    }
                    Ok(Message::Close(_)) => break,
                    Ok(_) => continue,
                    Err(error) => {
                        let refs = secret_refs(&hidden);
                        return Err(format!("network|{}", redact(&error.to_string(), &refs)));
                    }
                };
                let Ok(frame) = serde_json::from_str::<serde_json::Value>(&text) else {
                    continue;
                };
                if !sent && side_ready(&frame) {
                    let call = serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": SIDE_CALL_ID,
                        "method": method,
                        "params": params,
                    });
                    stream
                        .send(Message::Text(call.to_string().into()))
                        .await
                        .map_err(|error| format!("network|{error}"))?;
                    sent = true;
                    continue;
                }
                if sent && frame.get("id").and_then(|id| id.as_str()) == Some(SIDE_CALL_ID) {
                    let _ = stream.send(Message::Close(None)).await;
                    return side_answer(&frame);
                }
            }
            Err("network|The other gateway closed the connection".to_string())
        };
        tokio::time::timeout(std::time::Duration::from_secs(30), exchange)
            .await
            .map_err(|_| "timeout|The other gateway did not answer in time".to_string())?
    }

    /// The gateways saved on the signed-in Hermes host (`GET /api/gateway-connections`),
    /// always asked of the host itself, whichever gateway the socket is on.
    pub async fn host_gateways(&self) -> Result<serde_json::Value, String> {
        let session = self.signed_in().await?;
        let client = &session.client;
        let mut login = session.login.clone();
        login.relay.clear();
        let response = send_api(
            client,
            &login,
            reqwest::Method::GET,
            HOST_GATEWAYS_PATH,
            None,
        )
        .await?;
        let response = self
            .retry_unauthorized(&session, response, |mut fresh| {
                let client = client.clone();
                fresh.relay.clear();
                async move {
                    send_api(
                        &client,
                        &fresh,
                        reqwest::Method::GET,
                        HOST_GATEWAYS_PATH,
                        None,
                    )
                    .await
                }
            })
            .await?;
        if response.status().as_u16() == 404 {
            // An older host has no shared list: only its own gateway.
            return Ok(serde_json::json!({ "connections": [] }));
        }
        json_body(response).await
    }

    /// `POST /api/chat/file-upload` multipart field `file`. Cap is 16 MiB.
    pub async fn upload_file(
        &self,
        profile: &str,
        name: &str,
        bytes: &[u8],
    ) -> Result<serde_json::Value, String> {
        refuse_profile(profile)?;
        if bytes.len() > 16 * 1024 * 1024 {
            return Err("too_large|File is too large; cap is 16 MiB".into());
        }
        let session = self.signed_in().await?;
        let client = &session.client;
        let response = post_file(client, &session.login, profile, name, bytes).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                async move { post_file(&client, &fresh, profile, name, bytes).await }
            })
            .await?;
        json_body(response).await
    }

    /// `POST /api/chat/image-upload` JSON `{ data_url, filename }`. Cap is 25 MB.
    pub async fn upload_image(
        &self,
        profile: &str,
        filename: &str,
        data_url: &str,
    ) -> Result<serde_json::Value, String> {
        refuse_profile(profile)?;
        if data_url.len() > 25 * 1024 * 1024 * 4 / 3 + 64 {
            return Err("too_large|Image is too large; cap is 25 MB".into());
        }
        let session = self.signed_in().await?;
        let client = &session.client;
        let response = post_image(client, &session.login, profile, filename, data_url).await?;
        let response = self
            .retry_unauthorized(&session, response, |fresh| {
                let client = client.clone();
                async move { post_image(&client, &fresh, profile, filename, data_url).await }
            })
            .await?;
        json_body(response).await
    }

    async fn signed_in(&self) -> Result<Session, String> {
        let state = self.state.lock().await;
        let session = state
            .session
            .as_ref()
            .ok_or_else(|| "unauthorized|Sign in first".to_string())?;
        if session.login.is_oauth()
            && !connections::owns_login(&session.connection, &session.reauth)
        {
            return Err(CANCELLED.into());
        }
        if state.link.is_none() && !session.login.relay.is_empty() {
            // 同一宿主改用另一个 OAuth 账号时，保存的连接 id 可能不变。
            let same_host = crate::connections::active_login(&self.secrets_dir)?.is_some_and(
                |(host, login)| {
                    host.id == session.connection
                        && login
                            .is_some_and(|saved| saved.access_token == session.login.access_token)
                },
            );
            if !same_host {
                return Err(CANCELLED.into());
            }
        }
        Ok(session.clone())
    }

    async fn authenticate(&self, session: &Session) -> Result<Login, String> {
        // 只有等待者持有请求，完成或全部取消后，下一次 401 可以重新尝试。
        let request = {
            let mut flight = session
                .reauth
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let pending = flight
                .as_ref()
                .and_then(|weak| weak.upgrade())
                .filter(|f| f.peek().is_none());
            pending.unwrap_or_else(|| {
                let gateway = self.clone();
                let source = session.clone();
                let request = async move { gateway.authenticate_once(&source).await }
                    .boxed()
                    .shared();
                *flight = request.downgrade();
                request
            })
        };
        let mut next = request.await?;
        next.relay.clone_from(&session.login.relay);
        Ok(next)
    }

    async fn authenticate_once(&self, session: &Session) -> Result<Login, String> {
        if !session.login.is_oauth() {
            login_password(&session.client, &session.login).await?;
            return Ok(session.login.clone());
        }
        let saved =
            connections::saved_login(&self.secrets_dir, &session.connection, &session.reauth)?;
        if session.login.same_tokens(&saved) {
            return self.refresh_stored(session).await;
        }
        if !saved.has_session() {
            return Err("unauthorized|Sign in first".into());
        }
        Ok(saved)
    }

    async fn current_login(&self, session: &Session) -> Result<Login, String> {
        let current = self.signed_in().await?;
        if current.generation != session.generation {
            return Err(CANCELLED.into());
        }
        Ok(current.login)
    }

    async fn reauthenticate(&self, rejected: &Session) -> Result<Login, String> {
        // 旧请求只能用本代的刷新结果重试，不能带上同一槽位的另一次登录。
        let current = self.current_login(rejected).await?;
        if !current.has_session() {
            return Err("unauthorized|Sign in first".into());
        }
        if !rejected.login.same_tokens(&current) {
            return Ok(current);
        }
        let next = self.authenticate(rejected).await?;
        let current = self.current_login(rejected).await?;
        Ok(if rejected.login.same_tokens(&current) {
            next
        } else {
            current
        })
    }

    async fn store_refreshed(&self, session: &Session, next: &Login) -> Result<(), String> {
        // 切换后仍归原槽位。注销或重新登录已经改变该槽位时，不能复活旧凭据。
        let mut state = self.state.lock().await;
        connections::store_refreshed(
            &self.secrets_dir,
            &session.connection,
            &session.reauth,
            &session.login,
            next,
        )?;
        if let Some(current) = state
            .session
            .as_mut()
            .filter(|s| s.generation == session.generation)
        {
            current.login = next.clone();
        }
        Ok(())
    }

    async fn refresh_stored(&self, session: &Session) -> Result<Login, String> {
        let current = &session.login;
        match native_oauth::refresh(current).await {
            Ok(mut next) => {
                next.relay = current.relay.clone();
                self.store_refreshed(session, &next).await?;
                Ok(next)
            }
            Err(error) if error.starts_with("unauthorized|") => {
                let mut cleared = current.clone();
                cleared.access_token.clear();
                cleared.refresh_token.clear();
                cleared.expires_at = 0;
                self.store_refreshed(session, &cleared).await?;
                Err(error)
            }
            Err(error) => Err(error),
        }
    }

    async fn retry_unauthorized<F, Fut>(
        &self,
        session: &Session,
        response: reqwest::Response,
        again: F,
    ) -> Result<reqwest::Response, String>
    where
        F: FnOnce(Login) -> Fut,
        Fut: std::future::Future<Output = Result<reqwest::Response, String>>,
    {
        if response.status().as_u16() != 401 {
            return Ok(response);
        }
        again(self.reauthenticate(session).await?).await
    }

    pub async fn send(&self, socket_id: Option<&str>, frame: String) -> Result<(), String> {
        let state = self.state.lock().await;
        let sender = state
            .link
            .as_ref()
            .filter(|link| link.socket_id.as_deref() == socket_id)
            .and_then(|link| link.outbound.as_ref())
            .ok_or_else(|| "network|not connected".to_string())?;
        sender
            .send(frame)
            .map_err(|_| "network|not connected".to_string())
    }
}

#[allow(deprecated)]
fn install_crypto() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn websocket_url(base: &str) -> Result<String, String> {
    let trimmed = base.trim_end_matches('/');
    let http = format!("{trimmed}/api/ws");
    if let Some(rest) = http.strip_prefix("https://") {
        Ok(format!("wss://{rest}"))
    } else if let Some(rest) = http.strip_prefix("http://") {
        Ok(format!("ws://{rest}"))
    } else {
        Err("invalid_url|Server URL must use http or https".into())
    }
}

/// `PATCH {base}/api/profiles/{name}` with no doubled or trailing slash.
///
/// `path_segments_mut().push` inserts an extra slash when the path already
/// ends in `/`, which misses FastAPI's `/api/profiles/{name}` and lands on
/// the static webapp (HTTP 405).
pub fn profile_patch_target(base: &str, name: &str) -> Result<reqwest::Url, String> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
        || name.contains("..")
    {
        return Err("invalid_profile|Refused profile".into());
    }
    let root = base.trim().trim_end_matches('/');
    let mut url = reqwest::Url::parse(&format!("{root}/api/profiles"))
        .map_err(|error| format!("invalid_url|{error}"))?;
    {
        let mut segments = url
            .path_segments_mut()
            .map_err(|_| "invalid_url|Server URL cannot take a profile path".to_string())?;
        segments.push(name);
    }
    if url.path().contains("//") || url.path().ends_with('/') {
        return Err("invalid_url|Profile URL was not a single path".into());
    }
    Ok(url)
}

fn profile_patch_parts(
    base: &str,
    name: &str,
    new_name: &str,
) -> Result<(reqwest::Method, reqwest::Url, serde_json::Value), String> {
    Ok((
        reqwest::Method::PATCH,
        profile_patch_target(base, name)?,
        serde_json::json!({ "new_name": new_name }),
    ))
}

async fn patch_profile(
    client: &reqwest::Client,
    login: &Login,
    name: &str,
    new_name: &str,
) -> Result<reqwest::Response, String> {
    let (method, url, body) = profile_patch_parts(&login.api_base(), name, new_name)?;
    client
        .request(method, url)
        .headers(session_headers(login))
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

/// Percent-decode one path segment. `None` for a malformed escape or bytes
/// that are not UTF-8, so the caller refuses the path.
fn decode_segment(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = raw.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The path part of an API request split into decoded segments, after the
/// leading `/api`. Refused when any segment, once decoded, could change which
/// route the gateway serves: empty, `.` or `..` (the URL parser folds
/// `%2e%2e` into `..` before the request leaves), or one that hides a slash,
/// a backslash, a NUL or a second layer of escapes.
fn api_segments(bare: &str) -> Option<Vec<String>> {
    let rest = bare.strip_prefix("/api/")?;
    let mut segments = Vec::new();
    for raw in rest.split('/') {
        let segment = decode_segment(raw)?;
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || segment.contains(['/', '\\', '\0', '%'])
            || segment.chars().any(char::is_control)
        {
            return None;
        }
        segments.push(segment);
    }
    Some(segments)
}

fn allowed_api_path(method: &str, path: &str) -> Result<(reqwest::Method, String), String> {
    use reqwest::Method;
    let verb = match method {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "PATCH" => Method::PATCH,
        "DELETE" => Method::DELETE,
        _ => return Err("invalid_url|Method not allowed".into()),
    };
    let refused = || "invalid_url|Refused path".to_string();
    if !path.starts_with("/api/")
        || path.contains("..")
        || path.contains('\\')
        || path.contains('\0')
        || path.contains('#')
        || path.contains("://")
    {
        return Err(refused());
    }
    let bare = path.split('?').next().unwrap_or(path);
    let segments = api_segments(bare).ok_or_else(refused)?;
    let parts: Vec<&str> = segments.iter().map(String::as_str).collect();
    let is = |allowed: &[Method]| allowed.contains(&verb);
    let allowed = match parts.as_slice() {
        // Public gateway status. The About dialog reads its version.
        ["status"] => is(&[Method::GET]),
        // The dashboard credential write. Exactly this route, so
        // /api/env/reveal, the token-gated secret read, stays refused.
        ["env"] => is(&[Method::GET, Method::PUT, Method::DELETE]),
        ["skills", ..] | ["tools", "toolsets", ..] | ["mcp", "servers", ..] | ["cron", _, ..] => {
            true
        }
        // MCP sign-in status and cancel. The callback itself is the browser's, not ours.
        ["mcp", "oauth", "flows", _] => is(&[Method::GET, Method::DELETE]),
        ["model", _, ..] => true,
        // Bots: the list, one bot (deleting a bot is the only DELETE), and
        // its soul and model. Renames go through `profile_rename`.
        ["profiles"] => is(&[Method::GET]),
        ["profiles", _] => is(&[Method::GET, Method::DELETE]),
        ["profiles", _, "soul" | "model"] => is(&[Method::GET, Method::PUT]),
        // History: list, search, one session (read or retitle) and its export.
        // Nothing here deletes a session.
        ["sessions"] | ["sessions", "search"] => is(&[Method::GET]),
        ["sessions", _] => is(&[Method::GET, Method::PATCH]),
        ["sessions", _, "export"] => is(&[Method::GET]),
        // Memory: list a bot's entries, read, edit or delete one, or clear
        // the files. Switching the memory provider stays in Hermes Agent.
        ["memory"] => is(&[Method::GET]),
        ["memory", "reset"] => is(&[Method::POST]),
        ["learning", "graph"] => is(&[Method::GET]),
        ["learning", "node"] => is(&[Method::GET, Method::PUT, Method::DELETE]),
        // Voice: one recorded clip in, its transcript out; one reply in, its audio out.
        // Nothing else under /api/audio (no provider keys, no live sessions).
        ["audio", "transcribe" | "speak"] => is(&[Method::POST]),
        _ => false,
    };
    if !allowed {
        return Err(refused());
    }
    Ok((verb, path.to_string()))
}

async fn send_api(
    client: &reqwest::Client,
    login: &Login,
    method: reqwest::Method,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<reqwest::Response, String> {
    let url = reqwest::Url::parse(&format!("{}{}", login.api_base(), path))
        .map_err(|error| format!("invalid_url|{error}"))?;
    let mut request = client.request(method, url).headers(session_headers(login));
    if let Some(body) = body {
        request = request.json(&body);
    }
    request
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

fn refuse_profile(profile: &str) -> Result<(), String> {
    if profile.contains('/')
        || profile.contains('\\')
        || profile.contains("..")
        || profile.contains('\0')
    {
        return Err("invalid_profile|Refused profile".into());
    }
    Ok(())
}

fn safe_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or("file");
    let clean: String = base
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    if clean.is_empty() {
        "file".into()
    } else {
        clean
    }
}

async fn json_body(response: reqwest::Response) -> Result<serde_json::Value, String> {
    let status = response.status().as_u16();
    let text = response
        .text()
        .await
        .map_err(|error| format!("network|{error}"))?;
    let body: serde_json::Value = serde_json::from_str(&text).unwrap_or(serde_json::Value::Null);
    if (200..300).contains(&status) {
        return Ok(body);
    }
    let detail = detail_text(&body);
    let detail = if detail.is_empty() {
        text.trim().to_string()
    } else {
        detail
    };
    Err(if detail.is_empty() {
        format!("http|HTTP {status}")
    } else {
        format!("http|HTTP {status}: {detail}")
    })
}

fn detail_text(body: &serde_json::Value) -> String {
    let mut parts = Vec::new();
    match body.get("detail") {
        Some(serde_json::Value::String(text)) => parts.push(text.clone()),
        Some(serde_json::Value::Object(map)) => {
            if let Some(reason) = map.get("reason").and_then(|value| value.as_str()) {
                parts.push(reason.to_string());
            }
            if let Some(message) = map.get("message").and_then(|value| value.as_str()) {
                parts.push(message.to_string());
            }
            if parts.is_empty() {
                parts.push(body["detail"].to_string());
            }
        }
        Some(serde_json::Value::Array(items)) => {
            let line = format_validation(items);
            if !line.is_empty() {
                parts.push(line);
            }
        }
        Some(serde_json::Value::Null) | None => {}
        Some(other) => parts.push(other.to_string()),
    }
    if let Some(reason) = body.get("reason").and_then(|value| value.as_str()) {
        if !parts.iter().any(|part| part.contains(reason)) {
            parts.push(reason.to_string());
        }
    }
    parts.join(" ")
}

fn format_validation(items: &[serde_json::Value]) -> String {
    let mut lines = Vec::new();
    for item in items {
        let Some(msg) = item.get("msg").and_then(|value| value.as_str()) else {
            continue;
        };
        let msg = msg.trim();
        if msg.is_empty() {
            continue;
        }
        let field = item
            .get("loc")
            .and_then(|value| value.as_array())
            .and_then(|loc| {
                loc.iter().rev().find_map(|part| {
                    let text = part.as_str()?;
                    if text.is_empty() || text == "body" {
                        None
                    } else {
                        Some(text.to_string())
                    }
                })
            });
        lines.push(match field {
            Some(field) => format!("{field}: {msg}"),
            None => msg.to_string(),
        });
    }
    lines.join("; ")
}

fn http_failure(status: u16, body: &serde_json::Value) -> String {
    let detail = detail_text(body);
    if detail.is_empty() {
        format!("http|HTTP {status}")
    } else {
        format!("http|HTTP {status}: {detail}")
    }
}

async fn get_cron(
    client: &reqwest::Client,
    login: &Login,
    profile: &str,
) -> Result<reqwest::Response, String> {
    let mut url = reqwest::Url::parse(&format!("{}/api/cron/jobs", login.api_base()))
        .map_err(|error| format!("invalid_url|{error}"))?;
    if !profile.is_empty() {
        url.query_pairs_mut().append_pair("profile", profile);
    }
    client
        .get(url)
        .headers(session_headers(login))
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

async fn post_file(
    client: &reqwest::Client,
    login: &Login,
    profile: &str,
    name: &str,
    bytes: &[u8],
) -> Result<reqwest::Response, String> {
    let mut url = reqwest::Url::parse(&format!("{}/api/chat/file-upload", login.api_base()))
        .map_err(|error| format!("invalid_url|{error}"))?;
    if !profile.is_empty() {
        url.query_pairs_mut().append_pair("profile", profile);
    }
    let boundary = format!("hermes{}", uuid_boundary());
    let filename = safe_filename(name);
    let mut body = Vec::new();
    body.extend(format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    ).into_bytes());
    body.extend(bytes);
    body.extend(format!("\r\n--{boundary}--\r\n").into_bytes());
    let mut headers = session_headers(login);
    headers.insert(
        reqwest::header::CONTENT_TYPE,
        reqwest::header::HeaderValue::from_str(&format!(
            "multipart/form-data; boundary={boundary}"
        ))
        .map_err(|error| format!("invalid_url|{error}"))?,
    );
    client
        .post(url)
        .headers(headers)
        .body(body)
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

async fn post_image(
    client: &reqwest::Client,
    login: &Login,
    profile: &str,
    filename: &str,
    data_url: &str,
) -> Result<reqwest::Response, String> {
    let mut url = reqwest::Url::parse(&format!("{}/api/chat/image-upload", login.api_base()))
        .map_err(|error| format!("invalid_url|{error}"))?;
    if !profile.is_empty() {
        url.query_pairs_mut().append_pair("profile", profile);
    }
    client
        .post(url)
        .headers(session_headers(login))
        .json(&serde_json::json!({ "data_url": data_url, "filename": safe_filename(filename) }))
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

fn uuid_boundary() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}")
}

async fn download_file(
    client: &reqwest::Client,
    login: &Login,
    path: &str,
    profile: &str,
) -> Result<reqwest::Response, String> {
    let mut url = reqwest::Url::parse(&format!("{}/api/files/download", login.api_base()))
        .map_err(|error| format!("invalid_url|{error}"))?;
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("path", path);
        if !profile.is_empty() {
            query.append_pair("profile", profile);
        }
    }
    client
        .get(url)
        .headers(session_headers(login))
        .send()
        .await
        .map_err(|error| format!("network|{error}"))
}

fn session_headers(login: &Login) -> reqwest::header::HeaderMap {
    auth_headers(login.access_bearer().as_deref())
}

fn secret_refs(values: &[String]) -> Vec<&str> {
    values
        .iter()
        .filter(|value| value.len() >= 4)
        .map(String::as_str)
        .collect()
}

async fn login_password(client: &reqwest::Client, login: &Login) -> Result<(), String> {
    let url = format!(
        "{}/auth/password-login",
        login.server_url.trim_end_matches('/')
    );
    let response = client
        .post(&url)
        .headers(native_headers(None))
        .json(&serde_json::json!({
            "provider": "basic",
            "username": login.username,
            "password": login.password,
            "next": ""
        }))
        .send()
        .await
        .map_err(|error| {
            format!(
                "network|{}",
                redact(&error.to_string(), &[login.password.as_str()])
            )
        })?;
    map_status(response.status().as_u16(), "login")
}

async fn mint_ticket(client: &reqwest::Client, login: &Login) -> Result<String, String> {
    let base = login.server_url.trim_end_matches('/');
    let headers = session_headers(login);
    if !login.relay.is_empty() {
        let response = client
            .post(format!("{base}{RELAY_TICKET_PATH}"))
            .headers(headers)
            .send()
            .await
            .map_err(|error| format!("network|{error}"))?;
        if response.status().as_u16() == 404 {
            return Err(
                "relay_unsupported|This Hermes host does not relay to other gateways".into(),
            );
        }
        return read_ticket(response).await;
    }
    // A bearer session uses the auth ticket. The webapp socket ticket is the
    // cookie path, and a session-token ticket does not open the signed-in socket.
    let (primary, fallback) = if login.access_bearer().is_some() {
        (FALLBACK_PATH, SOCKET_PATH)
    } else {
        (SOCKET_PATH, FALLBACK_PATH)
    };
    let response = client
        .post(format!("{base}{primary}"))
        .headers(headers.clone())
        .send()
        .await
        .map_err(|error| format!("network|{error}"))?;
    if response.status().as_u16() == 404 {
        let response = client
            .post(format!("{base}{fallback}"))
            .headers(headers)
            .send()
            .await
            .map_err(|error| format!("network|{error}"))?;
        return read_ticket(response).await;
    }
    read_ticket(response).await
}

async fn read_ticket(response: reqwest::Response) -> Result<String, String> {
    map_status(response.status().as_u16(), "ticket")?;
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("ticket|{error}"))?;
    body.get("ticket")
        .and_then(|value| value.as_str())
        .filter(|ticket| !ticket.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "ticket|The server did not return a ticket".into())
}

/// The gateway announced itself: `{"method": "event", "params": {"type": "gateway.ready"}}`.
fn side_ready(frame: &serde_json::Value) -> bool {
    frame.get("method").and_then(|value| value.as_str()) == Some("event")
        && frame
            .pointer("/params/type")
            .and_then(|value| value.as_str())
            == Some("gateway.ready")
}

/// The call's result, or `rpc|<code>|<message>` the page turns back into an RPC error.
fn side_answer(frame: &serde_json::Value) -> Result<serde_json::Value, String> {
    if let Some(error) = frame.get("error") {
        let code = error
            .get("code")
            .and_then(|value| value.as_i64())
            .unwrap_or(0);
        let message = error
            .get("message")
            .and_then(|value| value.as_str())
            .unwrap_or("The other gateway refused the call");
        return Err(format!("rpc|{code}|{message}"));
    }
    Ok(frame
        .get("result")
        .cloned()
        .unwrap_or(serde_json::Value::Null))
}

/// What the host's answer to a relayed socket means. The host refuses with
/// 401 when its own sign-in is missing and with 403 when it could not reach
/// the other gateway (`webapp_relay_proxy`), so a 403 here is not the user's
/// fault and must not send them back to sign in.
fn relay_socket_failure(status: u16) -> Option<&'static str> {
    match status {
        401 => Some("unauthorized|The Hermes host session expired"),
        403 | 502 | 503 | 504 => {
            Some("relay_unreachable|The gateway did not answer through the Hermes host")
        }
        404 => Some("relay_missing|This gateway is no longer on the Hermes host"),
        _ => None,
    }
}

fn map_status(status: u16, stage: &str) -> Result<(), String> {
    match status {
        200..=299 => Ok(()),
        401 if stage == "login" => Err("invalid_credentials|Invalid credentials".into()),
        401 => Err("unauthorized|Unauthorized".into()),
        403 => Err("forbidden|Forbidden".into()),
        429 => Err("rate_limited|Too many attempts".into()),
        other => Err(format!("http|HTTP {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::{self, Slot};
    use futures_util::StreamExt;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::{timeout, Duration};
    use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

    struct Attempt {
        dial: JoinHandle<Result<(), String>>,
        peer: TcpStream,
        events: mpsc::UnboundedReceiver<String>,
    }

    async fn read_headers(peer: &mut TcpStream) -> String {
        let mut reader = BufReader::new(peer);
        let mut headers = String::new();
        while !headers.ends_with("\r\n\r\n") {
            assert_ne!(
                reader.read_line(&mut headers).await.unwrap(),
                0,
                "partial HTTP"
            );
        }
        headers
    }

    async fn attempt(gateway: &Gateway, id: Option<&str>) -> Attempt {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let login = Login {
            server_url: format!("http://{}", listener.local_addr().unwrap()),
            auth: "oauth".into(),
            access_token: "fixture".into(),
            expires_at: native_oauth::unix_now() + 3600,
            ..Login::default()
        };
        crate::connections::remember(&gateway.secrets_dir, &login).unwrap();
        connect_peer(gateway, id, &listener).await
    }

    async fn connect_peer(gateway: &Gateway, id: Option<&str>, listener: &TcpListener) -> Attempt {
        let (dial, events) = start_dial(gateway, id);
        accept_ticket(dial, events, listener).await
    }

    fn start_dial(
        gateway: &Gateway,
        id: Option<&str>,
    ) -> (
        JoinHandle<Result<(), String>>,
        mpsc::UnboundedReceiver<String>,
    ) {
        let gateway = gateway.clone();
        let id = id.map(str::to_owned);
        let (tx, events) = mpsc::unbounded_channel();
        let dial = tokio::spawn(async move {
            gateway
                .connect(id, move |event| {
                    let line = match event {
                        Event::State(state) => state.to_owned(),
                        Event::Frame(text) => format!("frame:{text}"),
                        Event::KeepAlive(on) => format!("keep:{on}"),
                    };
                    let _ = tx.send(line);
                })
                .await
        });
        (dial, events)
    }

    async fn accept_ticket(
        dial: JoinHandle<Result<(), String>>,
        events: mpsc::UnboundedReceiver<String>,
        listener: &TcpListener,
    ) -> Attempt {
        let (mut ticket, _) = listener.accept().await.unwrap();
        let headers = read_headers(&mut ticket).await;
        assert!(headers.starts_with("POST /api/auth/ws-ticket "));
        respond(&mut ticket, "200 OK", r#"{"ticket":"fixture"}"#).await;
        let (peer, _) = listener.accept().await.unwrap();
        Attempt { dial, peer, events }
    }

    async fn respond(peer: &mut TcpStream, status: &str, body: &str) {
        peer.write_all(
            format!(
                "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .as_bytes(),
        )
        .await
        .unwrap();
    }

    async fn upgrade(
        attempt: Attempt,
    ) -> (WebSocketStream<TcpStream>, mpsc::UnboundedReceiver<String>) {
        let peer = tokio_tungstenite::accept_hdr_async(
            attempt.peer,
            |_: &Request, mut response: Response| {
                response
                    .headers_mut()
                    .insert("sec-websocket-protocol", GATEWAY_PROTOCOL.parse().unwrap());
                Ok(response)
            },
        )
        .await
        .unwrap();
        attempt.dial.await.unwrap().unwrap();
        let mut events = attempt.events;
        for expected in ["connecting", "keep:true", "open"] {
            assert_eq!(events.recv().await.as_deref(), Some(expected));
        }
        (peer, events)
    }

    #[tokio::test]
    async fn unanswered_upgrade_should_end_before_the_watchdog() {
        let sandbox = crate::connections::tests::sandbox("gateway-stall");
        let gateway = Gateway::new(Arc::new(DebugLog::open(&sandbox.dir)), sandbox.dir.clone());
        for action in ["timeout", "logout", "disconnect"] {
            let started = std::time::Instant::now();
            let Attempt {
                dial,
                mut peer,
                mut events,
            } = timeout(Duration::from_secs(2), attempt(&gateway, Some("a")))
                .await
                .unwrap();
            let headers = timeout(Duration::from_secs(2), read_headers(&mut peer))
                .await
                .expect("no upgrade request");
            assert!(
                headers
                    .lines()
                    .any(|line| line.eq_ignore_ascii_case("Upgrade: websocket")),
                "missing WebSocket upgrade"
            );
            let mut lines = BufReader::new(peer).lines();
            assert_eq!(events.recv().await.as_deref(), Some("connecting"));
            let limit = match action {
                "logout" => {
                    timeout(Duration::from_secs(1), gateway.logout())
                        .await
                        .unwrap()
                        .unwrap();
                    assert!(crate::connections::active_login(&sandbox.dir)
                        .unwrap()
                        .unwrap()
                        .1
                        .is_none());
                    1
                }
                "disconnect" => {
                    timeout(Duration::from_secs(1), gateway.disconnect(Some("a")))
                        .await
                        .unwrap();
                    1
                }
                _ => 12,
            };
            let result = timeout(Duration::from_secs(limit), dial)
                .await
                .map(|joined| joined.unwrap());
            let eof = timeout(Duration::from_secs(2), lines.next_line())
                .await
                .expect("no EOF after dropping the dial")
                .unwrap();
            assert_eq!(eof, None);
            assert!(matches!(result, Ok(Err(_))), "dial outlived the watchdog");
            let error = result.unwrap().unwrap_err();
            if action != "timeout" {
                assert!(error.starts_with("cancelled|"));
            } else {
                assert!(error.starts_with("timeout|"));
                assert!(started.elapsed() >= Duration::from_secs(10));
                assert_eq!(events.recv().await.unwrap(), format!("error:{error}"));
            }
            assert_eq!(events.recv().await, None);
            assert!(gateway.signed_in().await.is_err());
            assert!(gateway.send(Some("a"), "stale".into()).await.is_err());
        }
    }

    #[tokio::test]
    async fn only_the_current_socket_can_send_emit_or_release_keep_alive() {
        let sandbox = crate::connections::tests::sandbox("gateway-ownership");
        let gateway = Gateway::new(Arc::new(DebugLog::open(&sandbox.dir)), sandbox.dir.clone());
        timeout(Duration::from_secs(5), async {
            let mut pending = attempt(&gateway, Some("pending")).await;
            assert!(read_headers(&mut pending.peer)
                .await
                .starts_with("GET /api/ws "));
            let (mut a, mut first) = upgrade(attempt(&gateway, Some("a")).await).await;
            assert!(pending
                .dial
                .await
                .unwrap()
                .unwrap_err()
                .starts_with("cancelled|"));
            assert_eq!(pending.peer.read(&mut [0]).await.unwrap(), 0);
            let old = gateway.signed_in().await.unwrap();
            let (mut b, mut second) = upgrade(attempt(&gateway, Some("b")).await).await;
            assert_eq!(a.get_mut().read(&mut [0]).await.unwrap(), 0);
            assert_eq!(first.recv().await.as_deref(), Some("keep:false"));
            assert_eq!(first.recv().await, None);

            gateway.disconnect(Some("a")).await;
            assert!(gateway.send(Some("a"), "old".into()).await.is_err());
            assert_eq!(gateway.reauthenticate(&old).await.unwrap_err(), CANCELLED);
            let mut state = gateway.state.lock().await;
            let (tx, _rx) = mpsc::unbounded_channel();
            assert!(!state.open(old.clone(), tx));
            assert!(!state.frame(old.generation, "late"));
            state.finish(old.generation, "error:late");
            state.finish(old.generation, "closed");
            drop(state);
            gateway.send(Some("b"), "new".into()).await.unwrap();
            assert_eq!(b.next().await.unwrap().unwrap().to_text().unwrap(), "new");
            b.send(Message::Text("reply".into())).await.unwrap();
            assert_eq!(second.recv().await.as_deref(), Some("frame:reply"));
            let late_refresh = gateway.signed_in().await.unwrap();
            gateway.disconnect(Some("b")).await;
            gateway.disconnect(Some("b")).await;
            assert_eq!(b.get_mut().read(&mut [0]).await.unwrap(), 0);
            assert_eq!(second.recv().await.as_deref(), Some("keep:false"));
            assert_eq!(second.recv().await, None);
            assert!(gateway.send(Some("b"), "stale".into()).await.is_err());

            gateway.logout().await.unwrap();
            assert!(gateway
                .store_refreshed(&late_refresh, &late_refresh.login)
                .await
                .is_err());
            assert!(crate::connections::active_login(&sandbox.dir)
                .unwrap()
                .unwrap()
                .1
                .is_none());

            let (peer, mut smoke) = upgrade(attempt(&gateway, None).await).await;
            drop(peer);
            assert_eq!(smoke.recv().await.as_deref(), Some("keep:false"));
            assert_eq!(smoke.recv().await.as_deref(), Some("closed"));
            assert_eq!(smoke.recv().await, None);
            assert!(gateway.send(None, "stale".into()).await.is_err());
        })
        .await
        .unwrap();
    }

    #[test]
    fn a_side_call_waits_for_ready_and_reads_its_answer() {
        assert!(side_ready(&serde_json::json!({
            "jsonrpc": "2.0", "method": "event", "params": {"type": "gateway.ready", "payload": {}}
        })));
        assert!(!side_ready(&serde_json::json!({
            "jsonrpc": "2.0", "method": "event", "params": {"type": "message.delta"}
        })));
        assert_eq!(
            side_answer(&serde_json::json!({"id": "side-1", "result": {"grant": "g"}})).unwrap(),
            serde_json::json!({"grant": "g"})
        );
        assert_eq!(
            side_answer(&serde_json::json!({
                "id": "side-1", "error": {"code": 4120, "message": "room_link_unavailable"}
            }))
            .unwrap_err(),
            "rpc|4120|room_link_unavailable"
        );
        assert!(SIDE_METHODS.contains(&"groups.peer.invite"));
        assert!(!SIDE_METHODS.contains(&"groups.peer.register"));
    }

    #[test]
    fn a_relay_refusal_is_not_a_wrong_password() {
        assert!(relay_socket_failure(403)
            .unwrap()
            .starts_with("relay_unreachable|"));
        assert!(relay_socket_failure(502)
            .unwrap()
            .starts_with("relay_unreachable|"));
        assert!(relay_socket_failure(404)
            .unwrap()
            .starts_with("relay_missing|"));
        assert!(relay_socket_failure(401)
            .unwrap()
            .starts_with("unauthorized|"));
        assert_eq!(relay_socket_failure(500), None);
    }

    fn oauth_login(listener: &TcpListener, label: &str) -> Login {
        native_oauth::OAuthSession {
            access_token: format!("{label}-access"),
            refresh_token: format!("{label}-refresh"),
            expires_at: native_oauth::unix_now() + 3600,
            provider: "fixture".into(),
        }
        .into_login(format!("http://{}", listener.local_addr().unwrap()))
    }

    #[cfg(not(target_os = "android"))]
    #[tokio::test]
    async fn denied_logout_must_not_restore_the_old_session_after_unlock() {
        use secrets::test_keyring::LOCKED;
        let sandbox = connections::tests::sandbox("logout-denied");
        let dir = &sandbox.dir;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gateway = Gateway::new(Arc::new(DebugLog::open(dir)), dir.clone());
        LOCKED.set(Some(false));
        let first = oauth_login(&listener, "first");
        let id = connections::remember(dir, &first).unwrap();
        assert!(connections::dial_login(dir).unwrap().1.has_session());
        LOCKED.set(Some(true));
        assert!(gateway.logout().await.unwrap_err().starts_with("locked|"));
        LOCKED.set(Some(false));
        let (entry, login) = connections::active_login(dir).unwrap().unwrap();
        assert_eq!(entry.id, id);
        let restored = login.is_some_and(|login| login.has_session());
        let dialable = connections::dial_login(dir).is_ok();
        gateway.logout().await.unwrap();
        assert!(connections::active_login(dir).unwrap().unwrap().1.is_none());
        assert!(secrets::load(dir, Slot::Connection(&id)).unwrap().is_none());
        assert!(
            !restored && !dialable,
            "refused clear restored={restored}, dialable={dialable}; retry cleared the slot"
        );
    }

    #[tokio::test]
    async fn late_cloud_commit_must_not_redirect_the_next_dial() {
        let sandbox = crate::connections::tests::sandbox("late-cloud-login");
        let gateway = Gateway::new(Arc::new(DebugLog::open(&sandbox.dir)), sandbox.dir.clone());
        let a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        timeout(Duration::from_secs(5), async {
            let (mut original, _) = upgrade(attempt(&gateway, Some("original")).await).await;
            connections::begin_cloud("first".into());
            let pending = oauth_login(&a, "a");
            gateway.logout().await.unwrap();
            assert_eq!(original.get_mut().read(&mut [0]).await.unwrap(), 0);
            let current = oauth_login(&b, "b");
            connections::begin_cloud("second".into());
            let id = connections::commit_login(&sandbox.dir, &current, Some("second")).unwrap();
            let (mut peer, _) = upgrade(connect_peer(&gateway, Some("b"), &b).await).await;
            gateway.disconnect(Some("b")).await;
            assert_eq!(peer.get_mut().read(&mut [0]).await.unwrap(), 0);

            let late = connections::commit_login(&sandbox.dir, &pending, Some("first"));
            let (active, saved) = crate::connections::active_login(&sandbox.dir).unwrap().unwrap();
            let redial_b = tokio::select! {
                accepted = a.accept() => {
                    let (mut ticket, _) = accepted.unwrap();
                    assert!(read_headers(&mut ticket).await.starts_with("POST /api/auth/ws-ticket "));
                    false
                }
                next = connect_peer(&gateway, Some("next"), &b) => {
                    let (_peer, _) = upgrade(next).await;
                    true
                }
            };
            gateway.disconnect(Some("next")).await;
            assert!(late.unwrap_err().starts_with("cancelled|"));
            assert_eq!(
                (active.id == id, saved.unwrap().server_url == current.server_url, redial_b),
                (true, true, true),
                "expected B in the active book, saved login and redial ticket target"
            );
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn pending_http_refresh_does_not_block_another_login() {
        independent_login(false, false).await;
        independent_login(true, false).await;
        independent_login(true, true).await;
    }

    async fn independent_login(same_slot: bool, rejected: bool) {
        let sandbox = crate::connections::tests::sandbox("independent-refresh");
        let dir = &sandbox.dir;
        let gateway = Gateway::new(Arc::new(DebugLog::open(dir)), dir.clone());
        let a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = if same_slot { &a } else { &b };
        timeout(Duration::from_secs(12), async {
            let old = crate::connections::remember(dir, &oauth_login(&a, "old")).unwrap();
            let (_a, _) = upgrade(connect_peer(&gateway, Some("a"), &a).await).await;
            let first = gateway.signed_in().await.unwrap();
            let (mut pending, http) = start_refresh(&gateway, &a).await;
            gateway.disconnect(Some("a")).await;

            let mut current = oauth_login(target, "new");
            current.expires_at = native_oauth::unix_now() - 1;
            let active = crate::connections::remember(dir, &current).unwrap();
            assert_eq!(active == old, same_slot);
            let (mut dial, events) = start_dial(&gateway, Some("b"));
            let (mut refresh, _) = tokio::select! {
                result = &mut dial => panic!("B dial ended before its refresh: {:?}", result.unwrap()),
                peer = target.accept() => peer.unwrap(),
            };
            assert!(read_headers(&mut refresh).await.starts_with("POST /auth/native/refresh "));
            let body = |name| {
                serde_json::json!({
                    "access_token": name,
                    "refresh_token": format!("{name}-next"),
                    "expires_at": native_oauth::unix_now() + 3600
                }).to_string()
            };
            respond(&mut refresh, "200 OK", &body("b-new")).await;
            let (_b, _) = upgrade(accept_ticket(dial, events, target).await).await;
            assert_eq!(gateway.signed_in().await.unwrap().connection, active);
            if rejected {
                respond(&mut pending, "401 Unauthorized", "{}").await;
            } else {
                respond(&mut pending, "200 OK", &body("a-new")).await;
            }
            assert!(http.await.unwrap().is_err());
            if same_slot {
                assert!(gateway.authenticate(&first).await.unwrap_err().starts_with("cancelled|"));
            }
            let expected_old = if same_slot { "b-new" } else { "a-new" };
            for (slot, token) in [(&old, expected_old), (&active, "b-new")] {
                let login = secrets::load(dir, Slot::Connection(slot)).unwrap().unwrap();
                assert!(login.access_token == token);
                assert!(login.refresh_token == format!("{token}-next"));
            }
            assert!(gateway.signed_in().await.unwrap().login.access_token == "b-new");
            gateway.disconnect(Some("b")).await;
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn a_lone_http_refresh_still_belongs_to_a_after_dialing_b() {
        let sandbox = connections::tests::sandbox("lone-refresh");
        let dir = &sandbox.dir;
        let gateway = Gateway::new(Arc::new(DebugLog::open(dir)), dir.clone());
        let a = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let b = TcpListener::bind("127.0.0.1:0").await.unwrap();
        timeout(Duration::from_secs(5), async {
            let id = connections::remember(dir, &oauth_login(&a, "first")).unwrap();
            let (_a, _) = upgrade(connect_peer(&gateway, Some("a"), &a).await).await;
            // 不保留 signed_in() 的副本，断开后只有未完成的 HTTP 请求还持有 A。
            let (mut pending, http) = start_refresh(&gateway, &a).await;
            gateway.disconnect(Some("a")).await;
            let other = oauth_login(&b, "second");
            connections::remember(dir, &other).unwrap();
            let (_b, _) = upgrade(connect_peer(&gateway, Some("b"), &b).await).await;
            let rotated = oauth_login(&a, "rotated");
            let body = serde_json::json!({
                "access_token": rotated.access_token,
                "refresh_token": rotated.refresh_token,
                "expires_at": rotated.expires_at,
                "provider": rotated.provider,
            })
            .to_string();
            respond(&mut pending, "200 OK", &body).await;
            assert!(http.await.unwrap().is_err());
            assert!(gateway.signed_in().await.unwrap().login.access_token == other.access_token);
            gateway.disconnect(Some("b")).await;
            connections::activate(dir, &id).unwrap();
            let (_again, _) = upgrade(connect_peer(&gateway, Some("back"), &a).await).await;
            let back = gateway.signed_in().await.unwrap();
            assert!(back.login.access_token == rotated.access_token);
            assert!(back.login.refresh_token == rotated.refresh_token);
            gateway.disconnect(Some("back")).await;
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn waiting_401s_share_a_failed_refresh_but_a_later_request_can_retry() {
        let sandbox = connections::tests::sandbox("shared-503");
        let dir = &sandbox.dir;
        let gateway = Gateway::new(Arc::new(DebugLog::open(dir)), dir.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        connections::remember(dir, &oauth_login(&listener, "shared")).unwrap();
        timeout(Duration::from_secs(5), async {
            let (_peer, _events) = upgrade(connect_peer(&gateway, Some("a"), &listener).await).await;
            let (mut refresh, first) = start_refresh(&gateway, &listener).await;
            let session = gateway.signed_in().await.unwrap();
            let client = &session.client;
            let path = "/api/model/options";
            let (response, ()) = tokio::join!(
                send_api(client, &session.login, reqwest::Method::GET, path, None),
                async {
                    let (mut api, _) = listener.accept().await.unwrap();
                    assert!(read_headers(&mut api).await.starts_with("GET /api/model/options "));
                    respond(&mut api, "401 Unauthorized", "{}").await;
                }
            );
            let response = response.unwrap();
            assert_eq!(response.status(), 401);
            let second = gateway.retry_unauthorized(&session, response, |fresh| async move {
                send_api(client, &fresh, reqwest::Method::GET, path, None).await
            });
            tokio::pin!(second);
            // 第二次 401 已进入实际重认证等待，再允许第一个刷新返回。
            assert!(futures_util::poll!(&mut second).is_pending());
            let unavailable = "503 Service Unavailable";
            respond(&mut refresh, unavailable, "{}").await;
            let mut requests = 1;
            let result = tokio::select! {
                result = &mut second => result,
                peer = listener.accept() => {
                    let (mut repeated, _) = peer.unwrap();
                    // accept 可能先于请求头写出就绪，读头时要继续驱动客户端。
                    let (result, ()) = tokio::join!(second, async {
                        assert!(read_headers(&mut repeated).await.starts_with("POST /auth/native/refresh "));
                        requests += 1;
                        respond(&mut repeated, unavailable, "{}").await;
                    });
                    result
                }
            };
            assert_eq!(first.await.unwrap().unwrap_err(), "http|HTTP 503");
            assert_eq!(result.unwrap_err(), "http|HTTP 503");
            let (mut retry, later) = start_refresh(&gateway, &listener).await;
            respond(&mut retry, unavailable, "{}").await;
            assert_eq!(later.await.unwrap().unwrap_err(), "http|HTTP 503");
            gateway.disconnect(Some("a")).await;
            assert_eq!(requests, 1, "refresh POSTs for two overlapping 401s");
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn redial_shares_the_refresh_already_consumed_by_an_http_401() {
        let sandbox = crate::connections::tests::sandbox("gateway-redial-refresh");
        let gateway = Gateway::new(Arc::new(DebugLog::open(&sandbox.dir)), sandbox.dir.clone());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let login = Login {
            server_url: format!("http://{}", listener.local_addr().unwrap()),
            auth: "oauth".into(),
            access_token: "old".into(),
            refresh_token: "once".into(),
            ..Login::default()
        };
        let slot = crate::connections::remember(&sandbox.dir, &login).unwrap();
        let old = gateway.dial_session(0).await.unwrap();
        gateway.state.lock().await.session = Some(old.clone());
        timeout(Duration::from_secs(5), async {
            let (mut refresh, http) = start_refresh(&gateway, &listener).await;
            let connect = connect_peer(&gateway, Some("next"), &listener);
            tokio::pin!(connect);
            // 同一槽位的上次刷新尚未返回，新拨号不能再消费一次。
            assert!(timeout(Duration::from_millis(200), &mut connect)
                .await
                .is_err());
            let body = serde_json::json!({
                "access_token": "new",
                "refresh_token": "rotated",
                "expires_at": native_oauth::unix_now() + 3600
            });
            respond(&mut refresh, "200 OK", &body.to_string()).await;
            let (_peer, _events) = upgrade(connect.await).await;
            assert!(http.await.unwrap().is_err());
            assert!(gateway
                .store_refreshed(&old, &Login::default())
                .await
                .is_err());
            assert_eq!(gateway.signed_in().await.unwrap().login.access_token, "new");
            let stored = secrets::load(&sandbox.dir, Slot::Connection(&slot))
                .unwrap()
                .unwrap();
            assert_eq!(stored.refresh_token, "rotated");

            let (mut late, http) = start_refresh(&gateway, &listener).await;
            gateway.logout().await.unwrap();
            respond(&mut late, "200 OK", &body.to_string()).await;
            assert!(http.await.unwrap().is_err());
            assert!(secrets::load(&sandbox.dir, Slot::Connection(&slot))
                .unwrap()
                .is_none());
        })
        .await
        .unwrap();
    }

    async fn start_refresh(
        gateway: &Gateway,
        listener: &TcpListener,
    ) -> (TcpStream, JoinHandle<Result<serde_json::Value, String>>) {
        let http = gateway.clone();
        let request =
            tokio::spawn(async move { http.http_json("GET", "/api/model/options", None).await });
        let (mut api, _) = listener.accept().await.unwrap();
        assert!(read_headers(&mut api)
            .await
            .starts_with("GET /api/model/options "));
        respond(&mut api, "401 Unauthorized", "{}").await;
        let (mut refresh, _) = listener.accept().await.unwrap();
        assert!(read_headers(&mut refresh)
            .await
            .starts_with("POST /auth/native/refresh "));
        (refresh, request)
    }

    #[tokio::test]
    async fn a_refresh_that_ends_after_a_switch_stays_with_its_connection() {
        let sandbox = crate::connections::tests::sandbox("gateway-refresh");
        let dir = sandbox.dir.clone();
        let gateway = Gateway::new(Arc::new(DebugLog::open(&dir)), dir.clone());
        let old = Login {
            server_url: "https://a.example".into(),
            auth: "oauth".into(),
            access_token: "a-old".into(),
            refresh_token: "a-refresh".into(),
            ..Login::default()
        };
        let other = Login {
            server_url: "https://b.example".into(),
            username: "bob".into(),
            password: "pb".into(),
            ..Login::default()
        };
        let sign_in = |generation, id: &str, login: &Login| {
            Session::new(
                generation,
                id.into(),
                login.clone(),
                connections::tests::login_lock(id),
            )
            .unwrap()
        };
        secrets::save(&dir, Slot::Connection("c_a"), &old).unwrap();
        gateway.state.lock().await.session = Some(sign_in(1, "c_a", &old));
        let connection = gateway.signed_in().await.unwrap();

        // The user switches before the refresh for `c_a` comes back.
        gateway.state.lock().await.session = Some(sign_in(2, "c_b", &other));
        let mut rotated = old.clone();
        rotated.access_token = "a-new".into();
        gateway
            .store_refreshed(&connection, &rotated)
            .await
            .unwrap();

        let stored = secrets::load(&dir, Slot::Connection("c_a"))
            .unwrap()
            .unwrap();
        assert_eq!(stored.access_token, "a-new");
        assert!(secrets::load(&dir, Slot::Connection("c_b"))
            .unwrap()
            .is_none());
        let active = gateway.signed_in().await.unwrap();
        assert_eq!(active.connection, "c_b");
        assert_eq!(active.login.password, "pb");

        // Without a switch the in-memory login follows the refresh.
        secrets::save(&dir, Slot::Connection("c_a"), &old).unwrap();
        gateway.state.lock().await.session = Some(sign_in(3, "c_a", &old));
        let connection = gateway.signed_in().await.unwrap();
        gateway
            .store_refreshed(&connection, &rotated)
            .await
            .unwrap();
        assert_eq!(
            gateway.signed_in().await.unwrap().login.access_token,
            "a-new"
        );
    }

    #[test]
    fn profile_patch_url_is_one_segment_and_the_body_is_new_name() {
        let rooted = profile_patch_target("https://hermes.example", "teste123").unwrap();
        assert_eq!(
            rooted.as_str(),
            "https://hermes.example/api/profiles/teste123"
        );
        let slashed = profile_patch_target("https://hermes.example/", "teste123").unwrap();
        assert_eq!(
            slashed.as_str(),
            "https://hermes.example/api/profiles/teste123"
        );
        let nested = profile_patch_target("https://hermes.example/app/", "teste123").unwrap();
        assert_eq!(
            nested.as_str(),
            "https://hermes.example/app/api/profiles/teste123"
        );
        let encoded = profile_patch_target("https://hermes.example", "a b").unwrap();
        assert_eq!(
            encoded.as_str(),
            "https://hermes.example/api/profiles/a%20b"
        );
        assert!(!encoded.path().contains("//"));
        assert!(!encoded.path().ends_with('/'));
        assert!(profile_patch_target("https://hermes.example", "a/b").is_err());

        let (method, url, body) =
            profile_patch_parts("https://hermes.example/", "teste123", "novo_nome").unwrap();
        assert_eq!(method, reqwest::Method::PATCH);
        assert_eq!(url.path(), "/api/profiles/teste123");
        assert_eq!(body, serde_json::json!({ "new_name": "novo_nome" }));

        let scope = serde_json::json!({ "detail": { "reason": "profile_scope_mismatch" } });
        assert!(http_failure(403, &scope).contains("profile_scope_mismatch"));
        assert_eq!(http_failure(405, &serde_json::json!({})), "http|HTTP 405");

        let missing = serde_json::json!({
            "detail": [{
                "input": { "model": "kimi-k3.1-pro" },
                "loc": ["body", "provider"],
                "msg": "Field required",
                "type": "missing"
            }]
        });
        let message = http_failure(422, &missing);
        assert_eq!(message, "http|HTTP 422: provider: Field required");
        assert!(!message.contains('{'));
    }

    #[test]
    fn api_paths_stay_on_the_allowlist() {
        assert!(allowed_api_path("PUT", "/api/skills/toggle").is_ok());
        assert!(allowed_api_path("GET", "/api/cron/jobs?profile=default").is_ok());
        assert!(allowed_api_path("DELETE", "/api/profiles/pesquisa").is_ok());
        assert!(allowed_api_path("GET", "/api/sessions/s1/export").is_ok());
        assert!(allowed_api_path("GET", "/api/env").is_ok());
        assert!(allowed_api_path("PUT", "/api/env").is_ok());
        assert!(allowed_api_path("DELETE", "/api/env?profile=default").is_ok());
        assert!(allowed_api_path("POST", "/api/model/set").is_ok());
        assert!(allowed_api_path("POST", "/api/mcp/servers?profile=default").is_ok());
        assert!(allowed_api_path("DELETE", "/api/mcp/servers/docs?profile=default").is_ok());
        assert!(allowed_api_path("GET", "/api/mcp/oauth/flows/abc?profile=default").is_ok());
        assert!(allowed_api_path("GET", "/api/mcp/oauth/callback/docs").is_err());
        assert!(allowed_api_path("GET", "/api/env/reveal").is_err());
        assert!(allowed_api_path("POST", "/api/env/reveal").is_err());
        assert!(allowed_api_path("PUT", "/api/env/extra").is_err());
        assert!(allowed_api_path("GET", "/api/files/download?path=../secret").is_err());
        assert!(allowed_api_path("GET", "https://evil.example/api/skills").is_err());
        assert!(allowed_api_path("TRACE", "/api/skills").is_err());
        assert!(allowed_api_path("GET", "/api/status").is_ok());
        assert!(allowed_api_path("POST", "/api/status").is_err());
        assert!(allowed_api_path("GET", "/api/status/secret").is_err());
    }

    #[test]
    fn memory_routes_list_read_edit_and_delete_only() {
        assert!(allowed_api_path("GET", "/api/memory?profile=ada").is_ok());
        assert!(allowed_api_path("POST", "/api/memory/reset?profile=ada").is_ok());
        assert!(allowed_api_path("GET", "/api/learning/graph?profile=ada").is_ok());
        assert!(allowed_api_path(
            "GET",
            "/api/learning/node?profile=ada&id=memory%3Amemory%3A0%3Aab"
        )
        .is_ok());
        assert!(allowed_api_path("DELETE", "/api/learning/node?profile=ada").is_ok());
        assert!(allowed_api_path("PUT", "/api/learning/node?profile=ada").is_ok());
        // No provider switch and no provider setup from the app.
        assert!(allowed_api_path("POST", "/api/learning/node").is_err());
        assert!(allowed_api_path("PUT", "/api/memory/provider").is_err());
        assert!(allowed_api_path("PUT", "/api/memory/providers/honcho/config").is_err());
        assert!(allowed_api_path("GET", "/api/memory/reset").is_err());
        assert!(allowed_api_path("DELETE", "/api/learning/graph").is_err());
    }

    #[test]
    fn voice_uses_only_transcribe_and_speak() {
        assert!(allowed_api_path("POST", "/api/audio/transcribe?profile=default").is_ok());
        assert!(allowed_api_path("POST", "/api/audio/speak?profile=default").is_ok());
        assert!(allowed_api_path("GET", "/api/audio/transcribe").is_err());
        assert!(allowed_api_path("GET", "/api/audio/speak").is_err());
        assert!(allowed_api_path("GET", "/api/audio/voice-config").is_err());
        assert!(allowed_api_path("POST", "/api/audio/tts-lease").is_err());
        assert!(allowed_api_path("POST", "/api/audio/voice-live/session").is_err());
        assert!(allowed_api_path("POST", "/api/audio/transcribe/extra").is_err());
    }

    #[test]
    fn encoded_dot_segments_are_refused() {
        // The URL parser turns %2e%2e into .. and would walk out of the route.
        for path in [
            "/api/skills/%2e%2e/env/reveal",
            "/api/skills/%2E%2E/env/reveal",
            "/api/skills/.%2e/env/reveal",
            "/api/mcp/servers/%2e/x",
            "/api/profiles/a%2F..%2Fenv",
            "/api/profiles/a%5Cb",
            "/api/profiles/a%00b",
            "/api/profiles/%252e%252e",
            "/api/profiles/bad%zz",
            "/api/profiles/%ff",
            "/api/skills//toggle",
            "/api/skills/toggle/",
            "/api/status#x",
        ] {
            assert!(allowed_api_path("GET", path).is_err(), "{path}");
        }
        // Encoded names that stay one segment still pass.
        assert!(allowed_api_path("GET", "/api/profiles/caf%C3%A9/soul").is_ok());
        assert!(allowed_api_path("DELETE", "/api/mcp/servers/my%20docs?profile=a").is_ok());
    }

    #[test]
    fn profile_and_session_routes_are_narrow() {
        // What the webview sends.
        assert!(allowed_api_path("GET", "/api/profiles/ada/soul").is_ok());
        assert!(allowed_api_path("PUT", "/api/profiles/ada/soul").is_ok());
        assert!(allowed_api_path("GET", "/api/profiles/ada/model").is_ok());
        assert!(allowed_api_path("PUT", "/api/profiles/ada/model").is_ok());
        assert!(allowed_api_path("DELETE", "/api/profiles/ada").is_ok());
        assert!(allowed_api_path("GET", "/api/sessions?profile=ada&limit=100").is_ok());
        assert!(allowed_api_path("GET", "/api/sessions/search?profile=ada&q=x").is_ok());
        assert!(allowed_api_path("PATCH", "/api/sessions/s1?profile=ada").is_ok());
        assert!(allowed_api_path("GET", "/api/sessions/s1/export?profile=ada").is_ok());
        // DELETE only removes one whole bot, never a sub-resource or a session.
        assert!(allowed_api_path("DELETE", "/api/profiles").is_err());
        assert!(allowed_api_path("DELETE", "/api/profiles/ada/soul").is_err());
        assert!(allowed_api_path("DELETE", "/api/profiles/ada/anything/else").is_err());
        assert!(allowed_api_path("DELETE", "/api/sessions").is_err());
        assert!(allowed_api_path("DELETE", "/api/sessions/s1").is_err());
        assert!(allowed_api_path("DELETE", "/api/sessions/s1/export").is_err());
        // No unknown sub-routes, and no prefix look-alikes.
        assert!(allowed_api_path("GET", "/api/profiles/ada/env").is_err());
        assert!(allowed_api_path("POST", "/api/profiles/ada/soul").is_err());
        assert!(allowed_api_path("GET", "/api/sessions/s1/messages/x").is_err());
        assert!(allowed_api_path("GET", "/api/profilesx").is_err());
        assert!(allowed_api_path("GET", "/api/skillsx").is_err());
    }

    struct KillOnDrop(std::process::Child);

    impl Drop for KillOnDrop {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    async fn mock_gateway(port: u16, client: &reqwest::Client) -> (KillOnDrop, String) {
        // 隔离工作树中的 mock 是软链，Node 的入口参数须与模块的真实路径一致。
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
        let entry = root
            .join("mock/gateway.mjs")
            .canonicalize()
            .expect("mock entry");
        let child = std::process::Command::new("node")
            .arg(entry)
            .env("PORT", port.to_string())
            .current_dir(root)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("node mock");
        let guard = KillOnDrop(child);
        let base = format!("http://127.0.0.1:{port}");
        let health = format!("{base}/mock/health");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        loop {
            if client
                .get(&health)
                .send()
                .await
                .ok()
                .filter(|response| response.status().is_success())
                .is_some()
            {
                break;
            }
            if std::time::Instant::now() > deadline {
                panic!("mock did not start");
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }

        (guard, base)
    }

    #[tokio::test]
    async fn native_client_reaches_gateway_ready_without_origin() {
        let client = reqwest::Client::builder()
            .cookie_store(true)
            .build()
            .unwrap();
        let (_guard, base) = mock_gateway(18787, &client).await;

        let login = Login {
            server_url: base.clone(),
            username: "demo".into(),
            password: "demo".into(),
            ..Login::default()
        };
        login_password(&client, &login).await.unwrap();
        let ticket = mint_ticket(&client, &login).await.unwrap();
        let request = websocket_request(&websocket_url(&base).unwrap(), &ticket).unwrap();
        assert!(request.headers().get("origin").is_none());
        assert!(!request.uri().to_string().contains(&ticket));

        let (mut stream, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        let selected = response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        assert_eq!(selected, GATEWAY_PROTOCOL);
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let text = frame.to_text().unwrap();
        assert!(text.contains("gateway.ready"));
        assert!(text.contains("session_authority"));

        let sandbox = crate::connections::tests::sandbox("relay-host");
        let dir = &sandbox.dir;
        let host = crate::connections::remember(dir, &login).unwrap();
        crate::connections::set_route(dir, "office").unwrap();
        let gateway = Gateway::new(Arc::new(DebugLog::open(dir)), dir.clone());
        let error = gateway.connect(None, |_| {}).await.unwrap_err();
        assert!(error.starts_with("relay_unreachable|"));
        assert!(gateway.send(None, "stale".into()).await.is_err());
        let list = gateway.host_gateways().await.unwrap();
        assert!(list["connections"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == "office"));
        let other = Login {
            username: "other".into(),
            ..login
        };
        crate::connections::remember(dir, &other).unwrap();
        assert!(gateway.host_gateways().await.is_err());
        crate::connections::activate(dir, &host).unwrap();
        gateway.logout().await.unwrap();
        assert!(gateway.host_gateways().await.is_err());
    }

    #[tokio::test]
    async fn native_oauth_mints_a_bearer_ticket_and_rotates_refresh() {
        let (_guard, base) = mock_gateway(18788, &reqwest::Client::new()).await;

        let session = native_oauth::sign_in(&base, |url| async move {
            let browser = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::limited(4))
                .build()
                .unwrap();
            let response = browser
                .get(url)
                .send()
                .await
                .map_err(|error| format!("browser|{error}"))?;
            if !response.status().is_success() {
                return Err(format!("browser|HTTP {}", response.status()));
            }
            Ok(())
        })
        .await
        .unwrap();
        assert!(!session.access_token.is_empty());
        assert!(!session.refresh_token.is_empty());
        let first_access = session.access_token.clone();
        let login = session.into_login(base.clone());
        let client = reqwest::Client::builder()
            .cookie_store(false)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let ticket = mint_ticket(&client, &login).await.unwrap();
        let request = websocket_request(&websocket_url(&base).unwrap(), &ticket).unwrap();
        assert!(request.headers().get("origin").is_none());
        assert!(request.headers().get("authorization").is_none());
        let (mut stream, response) = tokio_tungstenite::connect_async(request).await.unwrap();
        let selected = response
            .headers()
            .get("sec-websocket-protocol")
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        assert_eq!(selected, GATEWAY_PROTOCOL);
        let frame = tokio::time::timeout(std::time::Duration::from_secs(5), stream.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(frame.to_text().unwrap().contains("gateway.ready"));

        let rotated = native_oauth::refresh(&login).await.unwrap();
        assert_ne!(rotated.access_token, first_access);
        assert_ne!(rotated.refresh_token, login.refresh_token);
        let stale = client
            .post(format!("{base}/api/auth/ws-ticket"))
            .headers(auth_headers(Some(&first_access)))
            .send()
            .await
            .unwrap();
        assert_eq!(stale.status(), reqwest::StatusCode::UNAUTHORIZED);
        let fresh = mint_ticket(&client, &rotated).await.unwrap();
        assert!(!fresh.is_empty());
    }
}
