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
    UI::{
        Accessibility::*,
        WindowsAndMessaging::{GA_ROOT, GetAncestor, GetForegroundWindow},
    },
};

pub struct Scan {
    pub focus: String,
    pub focused_password: bool,
    pub password_rects: Vec<[i32; 4]>,
    pub table: Option<Table>,
    pub hit: Option<Value>,
}

struct Query {
    window: usize,
    pid: u32,
    bounds: RECT,
    unrestricted: bool,
    point: Option<POINT>,
    tree: bool,
    reply: SyncSender<Result<Scan>>,
}

enum Request {
    Scan(Query),
    ActivePage {
        window: usize,
        pid: u32,
        requested: String,
        reply: SyncSender<bool>,
    },
}

pub struct Automation(SyncSender<Request>);

impl Automation {
    pub fn new() -> Result<Self> {
        let (send, recv) = sync_channel::<Request>(1);
        thread::Builder::new()
            .name("automation".into())
            .spawn(move || unsafe {
                if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                    return;
                }
                if let Ok(client) = Client::new() {
                    let mut last = None;
                    let mut heavy = None;
                    for request in recv {
                        let query = match request {
                            Request::Scan(query) => query,
                            Request::ActivePage {
                                window,
                                pid,
                                requested,
                                reply,
                            } => {
                                let matched =
                                    client.active_page_matches(HWND(window as _), pid, &requested);
                                let _ = reply.send(matched.unwrap_or(false));
                                continue;
                            }
                        };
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
            .try_send(Request::Scan(Query {
                window: target.hwnd.0 as usize,
                pid: target.pid,
                bounds: target.window,
                unrestricted: target.unrestricted,
                point,
                tree,
                reply,
            }))
            .map_err(|_| "accessibility_unavailable")?;
        match recv.recv_timeout(Duration::from_millis(200)) {
            Ok(res) => res,
            Err(_) if target.unrestricted => Ok(Scan {
                focus: format!("monitor-{:x}", target.monitor.0 as usize),
                focused_password: false,
                password_rects: Vec::new(),
                table: Some(Table::unavailable()),
                hit: None,
            }),
            Err(_) => Err("accessibility_timeout"),
        }
    }

    pub fn active_page_matches(
        &self,
        window: HWND,
        pid: u32,
        requested: &str,
        timeout: Duration,
    ) -> bool {
        let (reply, recv) = sync_channel(1);
        let request = Request::ActivePage {
            window: window.0 as usize,
            pid,
            requested: requested.to_owned(),
            reply,
        };
        self.0.try_send(request).is_ok()
            && recv
                .recv_timeout(timeout.min(Duration::from_millis(150)))
                .unwrap_or(false)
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
    // Query only the browser's visible document. An edit box, page text, title,
    // or a pending address-bar edit cannot prove the active navigation.
    unsafe fn active_page_matches(
        &self,
        hwnd: HWND,
        pid: u32,
        requested: &str,
    ) -> windows::core::Result<bool> {
        if GetForegroundWindow() != hwnd {
            return Ok(false);
        }
        let root = self.automation.ElementFromHandle(hwnd)?;
        if root.CurrentProcessId()? as u32 != pid {
            return Ok(false);
        }
        let document = self.automation.CreatePropertyCondition(
            UIA_ControlTypePropertyId,
            &VARIANT::from(UIA_DocumentControlTypeId.0),
        )?;
        let visible_document = self
            .automation
            .CreateAndCondition(&self.visible, &document)?;
        let pages = root.FindAll(TreeScope_Descendants, &visible_document)?;
        let count = pages.Length()?;
        if !(1..=128).contains(&count) {
            return Ok(false);
        }
        // A browser can expose visible iframe documents. Walk to the nearest
        // document or window root, avoiding a COM round trip for each DOM node.
        let window = self.automation.CreatePropertyCondition(
            UIA_NativeWindowHandlePropertyId,
            &VARIANT::from(hwnd.0 as i32),
        )?;
        let ancestors = self.automation.CreateOrCondition(&window, &document)?;
        let walker = self.automation.CreateTreeWalker(&ancestors)?;
        let candidates = (0..count).map(|index| {
            let page = pages.GetElement(index).ok()?;
            let parent = walker.GetParentElement(&page).ok()?;
            let top_level = self
                .automation
                .CompareElements(&parent, &root)
                .ok()?
                .as_bool();
            if !top_level && parent.CurrentControlType().ok()? != UIA_DocumentControlTypeId {
                return None;
            }
            Some((page, top_level))
        });
        let Some(page) = crate::open_check::unique_top_document(candidates) else {
            return Ok(false);
        };
        let value = page
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .and_then(|pattern| pattern.CurrentValue())
            .or_else(|_| {
                page.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(
                    UIA_LegacyIAccessiblePatternId,
                )?
                .CurrentValue()
            })?;
        Ok(GetForegroundWindow() == hwnd
            && !page.CurrentIsOffscreen()?.as_bool()
            && crate::open_check::same_page(requested, &value.to_string()))
    }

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
            UIA_BoundingRectanglePropertyId,
        ] {
            guard.AddProperty(id)?;
            cache.AddProperty(id)?;
        }
        for id in [
            UIA_NamePropertyId,
            UIA_ClassNamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
            UIA_NativeWindowHandlePropertyId,
            UIA_WindowIsModalPropertyId,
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

    unsafe fn collect_password_rects(&self, window: &IUIAutomationElement) -> Vec<[i32; 4]> {
        let mut out = Vec::new();
        let Ok(passwords) = window.FindAllBuildCache(TreeScope_Subtree, &self.password, &self.guard)
        else {
            return out;
        };
        let Ok(len) = passwords.Length() else {
            return out;
        };
        for i in 0..len.min(64) {
            let Ok(el) = passwords.GetElement(i) else {
                continue;
            };
            if el
                .CachedIsOffscreen()
                .map(|b| b.as_bool())
                .unwrap_or(false)
            {
                continue;
            }
            if let Ok(r) = el.CachedBoundingRectangle() {
                if r.right > r.left && r.bottom > r.top {
                    out.push([r.left, r.top, r.right, r.bottom]);
                }
            }
        }
        out
    }

    unsafe fn inspect(&self, query: &Query, tree: bool) -> Result<Scan> {
        if query.unrestricted {
            let focus_el = self.automation.GetFocusedElementBuildCache(&self.guard).ok();
            let focused_password = focus_el
                .as_ref()
                .and_then(|f| f.CachedIsPassword().ok())
                .is_some_and(|b| b.as_bool());
            let focus_id = focus_el
                .as_ref()
                .and_then(|f| identity(query.window, f).ok())
                .unwrap_or_else(|| format!("win-{:x}", query.window));

            let window_opt = self
                .automation
                .ElementFromHandleBuildCache(HWND(query.window as _), &self.cache)
                .ok();
            let window_is_modal = window_opt
                .as_ref()
                .is_some_and(|w| is_modal_window_element(w));
            let mut password_rects = window_opt
                .as_ref()
                .map(|w| self.collect_password_rects(w))
                .unwrap_or_default();
            let extra_start = Instant::now();
            for hwnd in crate::startup::visible_uncloaked_top_windows(query.window, 16) {
                if extra_start.elapsed() >= Duration::from_millis(45) {
                    break;
                }
                if let Ok(other_win) = self.automation.ElementFromHandle(hwnd) {
                    for rect in self.collect_password_rects(&other_win) {
                        if !password_rects.contains(&rect) {
                            password_rects.push(rect);
                        }
                    }
                }
            }

            let mut hit = None;
            if let Some(point) = query.point {
                if let Ok(full) = self.automation.ElementFromPointBuildCache(point, &self.cache) {
                    if !full
                        .CachedIsPassword()
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                    {
                        hit = entry(&full, 0, query, window_is_modal).ok().flatten();
                    }
                }
            }

            let table = tree.then(|| {
                let Some(ref window) = window_opt else {
                    return Table::unavailable();
                };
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
                        if element
                            .CachedIsPassword()
                            .map_err(|_| ())?
                            .as_bool()
                            || element
                                .CachedIsOffscreen()
                                .map_err(|_| ())?
                                .as_bool()
                        {
                            return Err(());
                        }
                        entry(&element, n, query, window_is_modal)
                    },
                )
            });

            return Ok(Scan {
                focus: focus_id,
                focused_password,
                password_rects,
                table,
                hit,
            });
        }

        let focus = self
            .automation
            .GetFocusedElementBuildCache(&self.guard)
            .map_err(|_| "secure_input")?;
        if focus.CachedProcessId().map_err(|_| "secure_input")? as u32 != query.pid
            && GetForegroundWindow().0 as usize != query.window
        {
            return Err("foreground_transition");
        }
        safe(&focus, query.pid)?;
        let identity = identity(query.window, &focus)?;
        let window = self
            .automation
            .ElementFromHandleBuildCache(HWND(query.window as _), &self.cache)
            .map_err(|_| "secure_input")?;
        let window_is_modal = is_modal_window_element(&window);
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
            hit = entry(&full, 0, query, window_is_modal).map_err(|_| "stale_context")?;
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
                    entry(&element, n, query, window_is_modal)
                },
            )
        });
        Ok(Scan {
            focus: identity,
            focused_password: false,
            password_rects: Vec::new(),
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

unsafe fn is_modal_window_element(window: &IUIAutomationElement) -> bool {
    if let Ok(val) = window.GetCachedPropertyValue(UIA_WindowIsModalPropertyId) {
        if bool::try_from(&val).unwrap_or(false) {
            return true;
        }
    }
    if let Ok(cls) = window.CachedClassName() {
        let s = cls.to_string();
        if is_dialog_class_name(&s) {
            return true;
        }
    }
    false
}

fn is_dialog_class_name(class_name: &str) -> bool {
    class_name == "#32770"
        || class_name.contains("ContentDialog")
        || class_name.contains("CredentialDialog")
}

unsafe fn resolve_element_root_window_id(el: &IUIAutomationElement, fallback_window: usize) -> u64 {
    if let Ok(native_hwnd) = el.CachedNativeWindowHandle() {
        if !native_hwnd.0.is_null() {
            let root = GetAncestor(native_hwnd, GA_ROOT);
            return if root.0.is_null() {
                native_hwnd.0 as usize as u64
            } else {
                root.0 as usize as u64
            };
        }
    }
    if fallback_window != 0 {
        let root = GetAncestor(HWND(fallback_window as _), GA_ROOT);
        if !root.0.is_null() {
            return root.0 as usize as u64;
        }
    }
    fallback_window as u64
}

unsafe fn entry(
    el: &IUIAutomationElement,
    n: usize,
    query: &Query,
    window_is_modal: bool,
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
    let window_id = resolve_element_root_window_id(el, query.window);
    let el_class = el
        .CachedClassName()
        .map(|s| s.to_string())
        .unwrap_or_default();
    let in_dialog = window_is_modal || is_dialog_class_name(&el_class);
    let mut obj = json!({
        "n": n,
        "role": role,
        "name": name,
        "bounds": [left, top, width, height],
        "enabled": enabled,
        "actions": actions,
        "ax_identifier": id,
        "window_id": window_id,
    });
    if in_dialog {
        obj["in_dialog"] = json!(true);
    }
    Ok(Some(obj))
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
