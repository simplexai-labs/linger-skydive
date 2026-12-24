//! Own all automation objects on one MTA worker. Timeouts discard the reply
//! channel, never a live COM object, and the work queue remains bounded.
use crate::{startup::Target, table::Table};
use serde_json::{json, Value};
use skydive_proto::Result;
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::mpsc::{sync_channel, SyncSender},
    thread,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    System::{
        Com::*,
        Variant::{VariantToInt32Array, VARIANT},
    },
    UI::Accessibility::*,
};

pub struct Scan {
    pub focus: String,
    pub table: Option<Table>,
    pub hit: Option<Value>,
}

struct Query {
    window: usize,
    pid: u32,
    bounds: RECT,
    point: Option<POINT>,
    tree: bool,
    reply: SyncSender<Result<Scan>>,
}

pub struct Automation(SyncSender<Query>);

impl Automation {
    pub fn new() -> Result<Self> {
        let (send, recv) = sync_channel::<Query>(1);
        thread::Builder::new()
            .name("automation".into())
            .spawn(move || unsafe {
                if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                    return;
                }
                if let Ok(client) = Client::new() {
                    let mut last = None;
                    let mut heavy = None;
                    for query in recv {
                        let now = Instant::now();
                        let scan = query.tree
                            && last.is_none_or(|(window, time)| {
                                window != query.window
                                    || now.duration_since(time) >= Duration::from_millis(500)
                            })
                            && heavy.is_none_or(|(window, time)| {
                                window != query.window
                                    || now.duration_since(time) >= Duration::from_secs(60)
                            });
                        let result = client.inspect(&query, scan);
                        if scan {
                            last = Some((query.window, now));
                            if now.elapsed() >= Duration::from_millis(120) {
                                heavy = last;
                            }
                        }
                        let _ = query.reply.send(result);
                    }
                }
                CoUninitialize();
            })
            .map_err(|_| "accessibility_unavailable")?;
        Ok(Self(send))
    }

    pub fn inspect(&self, target: &Target, point: Option<POINT>, tree: bool) -> Result<Scan> {
        let (reply, recv) = sync_channel(1);
        self.0
            .try_send(Query {
                window: target.hwnd.0 as usize,
                pid: target.pid,
                bounds: target.window,
                point,
                tree,
                reply,
            })
            .map_err(|_| "accessibility_unavailable")?;
        recv.recv_timeout(Duration::from_millis(150))
            .map_err(|_| "accessibility_timeout")?
    }
}

struct Client {
    automation: IUIAutomation2,
    guard: IUIAutomationCacheRequest,
    cache: IUIAutomationCacheRequest,
    password: IUIAutomationCondition,
    visible: IUIAutomationCondition,
}

impl Client {
    unsafe fn new() -> windows::core::Result<Self> {
        let automation: IUIAutomation2 =
            CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)?;
        automation.SetConnectionTimeout(400)?;
        automation.SetTransactionTimeout(400)?;
        let guard = automation.CreateCacheRequest()?;
        let cache = automation.CreateCacheRequest()?;
        for id in [
            UIA_IsPasswordPropertyId,
            UIA_RuntimeIdPropertyId,
            UIA_ProcessIdPropertyId,
            UIA_IsOffscreenPropertyId,
        ] {
            guard.AddProperty(id)?;
            cache.AddProperty(id)?;
        }
        for id in [
            UIA_NamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
        ] {
            cache.AddProperty(id)?;
        }
        let password =
            automation.CreatePropertyCondition(UIA_IsPasswordPropertyId, &VARIANT::from(true))?;
        let visible = automation.CreateAndCondition(
            &automation
                .CreatePropertyCondition(UIA_IsOffscreenPropertyId, &VARIANT::from(false))?,
            &automation.CreatePropertyCondition(UIA_IsPasswordPropertyId, &VARIANT::from(false))?,
        )?;
        Ok(Self {
            automation,
            guard,
            cache,
            password,
            visible,
        })
    }

    unsafe fn inspect(&self, query: &Query, tree: bool) -> Result<Scan> {
        let focus = self
            .automation
            .GetFocusedElementBuildCache(&self.guard)
            .map_err(|_| "secure_input")?;
        // A foreign focus during a foreground switch is not a password
        // verdict on our window. Do not read it or start a capture.
        if focus.CachedProcessId().map_err(|_| "secure_input")? as u32 != query.pid
            && windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow().0 as usize
                != query.window
        {
            return Err("foreground_transition");
        }
        safe(&focus, query.pid)?;
        let identity = identity(query.window, &focus)?;
        let window = self
            .automation
            .ElementFromHandle(HWND(query.window as _))
            .map_err(|_| "secure_input")?;
        // A background password field may still contribute pixels. Reject the entire
        // foreground window without asking for its text, value, or labels.
        let passwords = window
            .FindAllBuildCache(TreeScope_Subtree, &self.password, &self.guard)
            .map_err(|_| "secure_input")?;
        if passwords.Length().map_err(|_| "secure_input")? != 0 {
            return Err("secure_input");
        }
        let mut hit = None;
        if let Some(point) = query.point {
            let el = self
                .automation
                .ElementFromPointBuildCache(point, &self.guard)
                .map_err(|_| "secure_input")?;
            safe(&el, query.pid)?;
            let full = self
                .automation
                .ElementFromPointBuildCache(point, &self.cache)
                .map_err(|_| "stale_context")?;
            safe(&full, query.pid)?;
            if !self
                .automation
                .CompareElements(&el, &full)
                .map_err(|_| "stale_context")?
                .as_bool()
            {
                return Err("stale_context");
            }
            hit = entry(&full, 0, query).map_err(|_| "stale_context")?;
        }
        let table = tree.then(|| {
            let Ok(all) =
                window.FindAllBuildCache(TreeScope_Descendants, &self.visible, &self.cache)
            else {
                return Table::unavailable();
            };
            let start = Instant::now();
            let Ok(length) = all.Length() else {
                return Table::unavailable();
            };
            Table::collect(
                length,
                || start.elapsed() > Duration::from_millis(100),
                |i, n| {
                    let element = all.GetElement(i).map_err(|_| ())?;
                    safe(&element, query.pid).map_err(|_| ())?;
                    entry(&element, n, query)
                },
            )
        });
        Ok(Scan {
            focus: identity,
            table,
            hit,
        })
    }
}

unsafe fn safe(element: &IUIAutomationElement, pid: u32) -> Result<()> {
    if element
        .CachedIsPassword()
        .map_err(|_| "secure_input")?
        .as_bool()
        || element.CachedProcessId().map_err(|_| "secure_input")? as u32 != pid
        || element
            .CachedIsOffscreen()
            .map_err(|_| "secure_input")?
            .as_bool()
    {
        return Err("secure_input");
    }
    Ok(())
}

// Hash the cached runtime ID instead of exposing native handles or
// incurring one cross-process round trip per item.
unsafe fn identity(window: usize, el: &IUIAutomationElement) -> Result<String> {
    let variant = el
        .GetCachedPropertyValue(UIA_RuntimeIdPropertyId)
        .map_err(|_| "stale_context")?;
    let mut ids = [0i32; 64];
    let mut n = 0;
    VariantToInt32Array(&variant, &mut ids, &mut n).map_err(|_| "stale_context")?;
    if n == 0 || n as usize > ids.len() {
        return Err("stale_context");
    }
    let mut hash = DefaultHasher::new();
    window.hash(&mut hash);
    ids[..n as usize].hash(&mut hash);
    Ok(format!("{:016x}", hash.finish()))
}

#[allow(non_upper_case_globals)]
fn role(id: UIA_CONTROLTYPE_ID) -> Option<&'static str> {
    Some(match id {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => "AXButton",
        UIA_TextControlTypeId => "AXStaticText",
        UIA_HyperlinkControlTypeId => "AXLink",
        UIA_EditControlTypeId | UIA_SpinnerControlTypeId => "AXTextField",
        UIA_DocumentControlTypeId => "AXTextArea",
        UIA_CheckBoxControlTypeId => "AXCheckBox",
        UIA_RadioButtonControlTypeId => "AXRadioButton",
        UIA_ComboBoxControlTypeId => "AXPopUpButton",
        UIA_MenuItemControlTypeId => "AXMenuItem",
        UIA_TabItemControlTypeId => "AXTab",
        UIA_SliderControlTypeId | UIA_ScrollBarControlTypeId => "AXSlider",
        UIA_ListItemControlTypeId | UIA_TreeItemControlTypeId => "AXRow",
        UIA_DataItemControlTypeId => "AXCell",
        _ => return None,
    })
}

unsafe fn entry(
    el: &IUIAutomationElement,
    n: usize,
    query: &Query,
) -> std::result::Result<Option<Value>, ()> {
    let Some(role) = role(el.CachedControlType().map_err(|_| ())?) else {
        return Ok(None);
    };
    let RECT {
        left,
        top,
        right,
        bottom,
    } = el.CachedBoundingRectangle().map_err(|_| ())?;
    if left >= right || top >= bottom {
        return Ok(None);
    }
    // Static text provides read-only evidence, never a pointer action target.
    if role == "AXStaticText"
        && (n == 0
            || !inside(
                query.bounds,
                RECT {
                    left,
                    top,
                    right,
                    bottom,
                },
            ))
    {
        return Ok(None);
    }
    let name = if matches!(role, "AXTextField" | "AXTextArea") {
        String::new()
    } else {
        el.CachedName()
            .map_err(|_| ())?
            .to_string()
            .chars()
            .take(160)
            .collect()
    };
    if role == "AXStaticText" && name.trim().is_empty() {
        return Ok(None);
    }
    let enabled = el.CachedIsEnabled().map_err(|_| ())?.as_bool();
    let available = |id| {
        if !enabled || role == "AXStaticText" {
            return Ok(false);
        }
        let value = el.GetCachedPropertyValue(id).map_err(|_| ())?;
        bool::try_from(&value).map_err(|_| ())
    };
    let mut actions = Vec::new();
    if available(UIA_IsInvokePatternAvailablePropertyId)?
        || available(UIA_IsTogglePatternAvailablePropertyId)?
    {
        actions.push("AXPress");
    }
    if available(UIA_IsSelectionItemPatternAvailablePropertyId)? {
        actions.push("AXSelect");
    }
    let width = right.checked_sub(left).ok_or(())?;
    let height = bottom.checked_sub(top).ok_or(())?;
    let id = identity(query.window, el).map_err(|_| ())?;
    Ok(Some(
        json!({"n":n, "role":role, "name":name, "bounds":[left,top,width,height],
        "enabled":enabled, "actions":actions, "ax_identifier":id}),
    ))
}

fn inside(window: RECT, label: RECT) -> bool {
    label.left >= window.left
        && label.top >= window.top
        && label.right <= window.right
        && label.bottom <= window.bottom
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_are_static_and_must_fit_the_target() {
        assert_eq!(role(UIA_TextControlTypeId), Some("AXStaticText"));
        assert_eq!(role(UIA_EditControlTypeId), Some("AXTextField"));
        let window = RECT {
            left: -500,
            top: 40,
            right: -10,
            bottom: 200,
        };
        assert!(inside(window, window));
        assert!(!inside(
            window,
            RECT {
                left: -501,
                ..window
            }
        ));
        assert!(!inside(
            window,
            RECT {
                bottom: 201,
                ..window
            }
        ));
    }
}
