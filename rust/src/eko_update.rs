//! Updates of the Android app that came from GitHub. The work happens in `EkoUpdater.kt`.
use serde::Deserialize;
use tauri::{plugin::TauriPlugin, Wry};

#[cfg(target_os = "android")]
struct EkoUpdate(tauri::plugin::PluginHandle<Wry>);

#[derive(Deserialize)]
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct Waiting {
    version: Option<String>,
}

/// Looks for a newer release and downloads it. Returns its version only when Android wants a tap;
/// otherwise it installs by itself the next time eko is out of sight and silent.
#[tauri::command]
#[specta::specta]
pub(crate) async fn check_android_update(app: tauri::AppHandle) -> Result<Option<String>, String> {
    #[cfg(target_os = "android")]
    return call::<Waiting>(app, "check").await.map(|waiting| waiting.version);
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(None)
    }
}

#[tauri::command]
#[specta::specta]
pub(crate) async fn install_android_update(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "android")]
    return call::<()>(app, "install").await;
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Err("Only the Android app installs updates this way.".to_string())
    }
}

/// A download can take minutes, and the plugin call waits for it.
#[cfg(target_os = "android")]
async fn call<T: serde::de::DeserializeOwned + Send + 'static>(app: tauri::AppHandle, command: &'static str) -> Result<T, String> {
    use tauri::Manager;
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<EkoUpdate>().0.run_mobile_plugin::<T>(command, ()).map_err(|error| error.to_string())
    })
    .await
    .map_err(|error| error.to_string())?
}

pub fn init() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::<Wry>::new("eko-update")
        .setup(|_app, _api| {
            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                _app.manage(EkoUpdate(_api.register_android_plugin("com.codialo.eko.update", "EkoUpdatePlugin")?));
            }
            Ok(())
        })
        .build()
}
