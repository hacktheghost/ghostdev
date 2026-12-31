//! Everything the desktop shell does that is not a window: find the bundled files,
//! start `ghostdev-host` and the Node server the way `scripts/dev-host-stack.sh` does,
//! watch them, restart them, and stop them in order.
//!
//! The Tauri application (`../src-tauri`) only calls this crate, so that the logic can
//! be tested where the application cannot be built.

mod appimage;
mod backoff;
mod children;
mod control;
pub mod deeplink;
mod error;
pub mod external;
pub mod i18n;
pub mod nav;
mod net;
mod paths;
pub mod pick;
mod quit;
pub mod report;
pub mod reveal;
mod state;
mod supervisor;
pub mod update;
pub mod window;

pub use backoff::Backoff;
pub use children::{server_env, SCRUBBED_ENV};
pub use control::{read_host_json, HostClient, HostInfo};
pub use error::Error;
pub use net::{free_port, http_status};
pub use paths::{find_in_path, Layout};
pub use quit::{QuitDecision, QuitMode, QuitPolicy};
pub use state::{default_state_dir, ensure_state_dir, enter_key, log_tail, InstanceLock};
pub use supervisor::{Config, Event, HostOrigin, ShutdownReport, Step, Supervisor, Timeouts};

pub type Result<T> = std::result::Result<T, Error>;
