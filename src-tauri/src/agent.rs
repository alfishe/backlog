//! Agents control the app through the page: each call goes there as an event, and the page
//! answers with a command. The page owns the data, so everything an agent does is on screen.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use std::{env, fs, io};

use agent_server::json::{self, Value};
use agent_server::registry::{Code, Error as CallError, MethodResult};
use agent_server::{Agent, PORT};
use serde::{Deserialize, Serialize};
use store::{Error, Result};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::folder::Folder;

/// Overrides the port, for tests. 0 means any free one.
const PORT_VAR: &str = "PERSONAL_BACKLOG_MCP_PORT";
/// How long the page may take for one call.
const PATIENCE: Duration = Duration::from_secs(30);

#[derive(Default)]
pub struct Agents {
    server: Mutex<Option<Agent>>,
    calls: Arc<Mutex<Calls>>,
}

/// Calls the page has not answered yet.
#[derive(Default)]
struct Calls {
    open: bool,
    last: u64,
    waiting: HashMap<u64, Waiting>,
}

struct Waiting {
    answer: Sender<MethodResult>,
    /// The file or folder the agent named. The page never names one itself: it can only ask
    /// to use the one of a running call, so text in the backlog cannot reach other files.
    path: Option<PathBuf>,
    overwrite: bool,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Serialize)]
struct Call<'a> {
    id: u64,
    method: &'a str,
    args: String,
}

impl Agents {
    fn start(&self, app: &AppHandle) -> io::Result<()> {
        let mut server = lock(&self.server);
        if server.is_some() {
            return Ok(());
        }
        lock(&self.calls).open = true;
        let port = env::var(PORT_VAR).ok().and_then(|p| p.parse().ok()).unwrap_or(PORT);
        let (app, calls) = (app.clone(), self.calls.clone());
        let version = app.package_info().version.to_string();
        *server = Some(Agent::start(port, &version, Arc::new(move |method, args| call(&app, &calls, method, args)))?);
        Ok(())
    }

    /// Closes the port. Calls that still wait get an error.
    pub fn stop(&self) {
        {
            let mut calls = lock(&self.calls);
            calls.open = false;
            calls.waiting.clear();
        }
        let server = lock(&self.server).take();
        drop(server);
    }
}

fn call(app: &AppHandle, calls: &Mutex<Calls>, method: &str, args: &Value) -> MethodResult {
    let (sender, answer) = channel();
    let id = {
        let mut calls = lock(calls);
        if !calls.open {
            return Err(CallError::new(Code::Busy, "agent access was turned off"));
        }
        calls.last += 1;
        let id = calls.last;
        let path = args.get("path").and_then(Value::as_str).map(PathBuf::from);
        let overwrite = matches!(args.get("overwrite"), Some(Value::Bool(true)));
        calls.waiting.insert(id, Waiting { answer: sender, path, overwrite });
        id
    };
    let sent = app.emit("agent", Call { id, method, args: args.dump() });
    let result = match sent {
        Err(e) => Err(CallError::new(Code::Internal, e.to_string())),
        Ok(()) => wait(app, &answer),
    };
    lock(calls).waiting.remove(&id);
    result
}

/// macOS puts the page of a hidden window to sleep, even while it waits for an answer from
/// us, such as that a save is done. Running any script wakes it up.
fn wait(app: &AppHandle, answer: &Receiver<MethodResult>) -> MethodResult {
    let start = Instant::now();
    while start.elapsed() < PATIENCE {
        match answer.recv_timeout(Duration::from_millis(500)) {
            Ok(result) => return result,
            Err(RecvTimeoutError::Disconnected) => {
                return Err(CallError::new(Code::Busy, "agent access was turned off; the change may still have happened"));
            }
            Err(RecvTimeoutError::Timeout) => {
                if let Some(window) = app.get_webview_window(crate::window::LABEL) {
                    let _ = window.eval("0");
                }
            }
        }
    }
    Err(CallError::new(Code::Timeout, "the app did not answer; look at the result before you try again, the change may still have happened"))
}

/// What the Admin page shows.
#[derive(Serialize)]
pub struct AgentAccess {
    enabled: bool,
    url: Option<String>,
    /// The program for agents that start a server themselves.
    bridge: Option<PathBuf>,
    error: Option<String>,
}

/// The page is ready for calls. Opens the port, unless the user has turned that off.
#[tauri::command(async)]
pub fn agent_ready(app: AppHandle, folder: State<Folder>, agents: State<Agents>) -> AgentAccess {
    access(&app, &folder, &agents)
}

#[tauri::command(async)]
pub fn set_agent_access(app: AppHandle, folder: State<Folder>, agents: State<Agents>, enabled: bool) -> Result<AgentAccess> {
    folder.set_agents(enabled)?;
    Ok(access(&app, &folder, &agents))
}

fn access(app: &AppHandle, folder: &Folder, agents: &Agents) -> AgentAccess {
    let enabled = folder.agents();
    let error = if enabled {
        agents.start(app).err().map(|e| e.to_string())
    } else {
        agents.stop();
        None
    };
    AgentAccess { enabled, url: lock(&agents.server).as_ref().map(Agent::url), bridge: bridge(app).ok(), error }
}

/// The bridge is next to the app.
fn bridge(app: &AppHandle) -> io::Result<PathBuf> {
    let name = format!("personal-backlog-mcp{}", env::consts::EXE_SUFFIX);
    let path = env::current_exe()?.with_file_name(&name);
    if env::var_os("APPIMAGE").is_none() {
        return path.canonicalize().map(|_| path);
    }
    // An AppImage is at another place on each start, so keep a copy outside.
    let dir = app.path().app_data_dir().map_err(io::Error::other)?;
    let copy = dir.join(name);
    if fs::read(&copy).ok() != Some(fs::read(&path)?) {
        fs::create_dir_all(&dir)?;
        // A running bridge cannot be overwritten, but it can be replaced.
        let new = copy.with_extension("new");
        fs::copy(path, &new)?;
        fs::rename(new, &copy)?;
    }
    Ok(copy)
}

#[derive(Deserialize)]
pub struct CallFailure {
    code: Option<String>,
    message: String,
}

/// The page's answer to an `agent` event: JSON text, or an error.
#[tauri::command(async)]
pub fn agent_answer(agents: State<Agents>, id: u64, result: Option<String>, error: Option<CallFailure>) -> Result<()> {
    let result = match (result, error) {
        (_, Some(e)) => Err(CallError::new(code(e.code.as_deref()), e.message)),
        (Some(text), _) => json::parse(text.as_bytes()).map_err(|e| CallError::new(Code::Internal, e)),
        (None, None) => Ok(Value::Null),
    };
    // Nobody waits any more if the call took too long.
    if let Some(call) = lock(&agents.calls).waiting.remove(&id) {
        let _ = call.answer.send(result);
    }
    Ok(())
}

/// The path that the agent gave in this call, and whether it may be overwritten.
fn path_of(agents: &Agents, id: u64) -> Result<(PathBuf, bool)> {
    let calls = lock(&agents.calls);
    let call = calls.waiting.get(&id).ok_or_else(|| Error::Denied("The call is over".into()))?;
    match &call.path {
        Some(path) if path.is_absolute() => Ok((path.clone(), call.overwrite)),
        _ => Err(Error::Denied("path must be absolute".into())),
    }
}

#[tauri::command(async)]
pub fn agent_read_file(agents: State<Agents>, id: u64) -> Result<String> {
    let (path, _) = path_of(&agents, id)?;
    fs::read_to_string(&path).map_err(|e| Error::Io(format!("{}: {e}", path.display())))
}

#[tauri::command(async)]
pub fn agent_write_file(agents: State<Agents>, id: u64, content: String) -> Result<()> {
    let (path, overwrite) = path_of(&agents, id)?;
    let mut options = fs::OpenOptions::new();
    options.write(true);
    if overwrite { options.create(true).truncate(true) } else { options.create_new(true) };
    options.open(&path).and_then(|mut file| file.write_all(content.as_bytes())).map_err(|e| {
        let hint = if e.kind() == io::ErrorKind::AlreadyExists { "; overwrite: true replaces it" } else { "" };
        Error::Io(format!("{}: {e}{hint}", path.display()))
    })
}

#[tauri::command(async)]
pub fn agent_open_folder(agents: State<Agents>, folder: State<Folder>, id: u64) -> Result<()> {
    folder.set(&path_of(&agents, id)?.0)
}

/// Lets the user look at a step. Timers in the page are not reliable, see `web/agent.jsx`.
#[tauri::command(async)]
pub fn pause(ms: u64) {
    std::thread::sleep(Duration::from_millis(ms.min(2000)));
}

fn code(name: Option<&str>) -> Code {
    [Code::InvalidArgument, Code::NotFound, Code::TooLarge, Code::Busy, Code::Timeout]
        .into_iter()
        .find(|c| Some(c.name()) == name)
        .unwrap_or(Code::Internal)
}

/// Tell agents that are connected for events. `data` is JSON text.
#[tauri::command(async)]
pub fn agent_event(agents: State<Agents>, name: String, data: String) -> Result<()> {
    let data = json::parse(data.as_bytes()).map_err(Error::Io)?;
    if let Some(server) = lock(&agents.server).as_ref() {
        server.event(&name, data);
    }
    Ok(())
}
