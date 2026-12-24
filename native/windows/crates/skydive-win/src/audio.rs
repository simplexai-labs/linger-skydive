//! Track the default render endpoint without opening any recording device.
//! WASAPI is queried off the input path. Only known private outputs opt in.
use std::{
    sync::mpsc::{sync_channel, Receiver},
    thread,
    time::Duration,
};
use windows::Win32::{Media::Audio::*, System::Com::*};

unsafe fn route() -> windows::core::Result<&'static str> {
    let devices: IMMDeviceEnumerator =
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_INPROC_SERVER)?;
    let output = devices.GetDefaultAudioEndpoint(eRender, eMultimedia)?;
    let fields = output.OpenPropertyStore(STGM_READ)?;
    let form = fields.GetValue(&PKEY_AudioEndpoint_FormFactor)?;
    let factor = EndpointFormFactor(u32::try_from(&form)? as i32);
    Ok(if factor == Headphones || factor == Headset {
        "headphones"
    } else {
        "speaker"
    })
}

pub fn watch() -> Receiver<&'static str> {
    let (send, recv) = sync_channel(1);
    let _ = thread::Builder::new()
        .name("audio-route".into())
        .spawn(move || unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                return;
            }
            loop {
                if send.send(route().unwrap_or("speaker")).is_err() {
                    break;
                }
                thread::sleep(Duration::from_secs(1));
            }
            CoUninitialize();
        });
    recv
}
