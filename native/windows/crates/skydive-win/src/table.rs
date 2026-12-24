use serde_json::{json, Value};
use std::time::{Duration, Instant};

#[derive(Clone)]
pub(crate) struct Table {
    pub elements: Vec<Value>,
    pub truncated: bool,
}

impl Table {
    pub fn unavailable() -> Self {
        Self {
            elements: vec![],
            truncated: true,
        }
    }

    // Only the time and size limits bound this pass. Continue past excess
    // read-only labels so later actionable controls retain their indices.
    pub fn collect(
        length: i32,
        expired: impl Fn() -> bool,
        mut read: impl FnMut(i32, usize) -> Result<Option<Value>, ()>,
    ) -> Self {
        let mut elements = vec![];
        let mut labels = vec![];
        let mut truncated = !(0..=350).contains(&length);
        for i in 0..length.min(350) {
            if expired() {
                truncated = true;
                break;
            }
            match read(i, elements.len() + 1) {
                Ok(Some(item)) if item["role"] != "AXStaticText" => elements.push(item),
                Ok(Some(item)) if labels.len() < 24 => labels.push(item),
                Ok(Some(_)) | Err(()) => truncated = true,
                Ok(None) => (),
            }
        }
        for mut label in labels {
            label["n"] = json!(elements.len() + 1);
            elements.push(label);
        }
        Self {
            elements,
            truncated,
        }
    }
}

#[derive(Default)]
pub(crate) struct Recent(Option<(String, Instant, Table)>);

impl Recent {
    // A missing refresh means throttling. An attempted but failed refresh
    // supplies an unavailable table and invalidates any previous result.
    pub fn resolve(&mut self, focus: &str, fresh: Option<Table>) -> Table {
        if let Some(table) = fresh {
            self.0 = Some((focus.to_owned(), Instant::now(), table.clone()));
            return table;
        }
        if let Some((id, at, table)) = &self.0 {
            if id == focus && at.elapsed() < Duration::from_millis(500) {
                return table.clone();
            }
        }
        Table::unavailable()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_mark_only_incomplete_enumerations() {
        for n in [-1, 0, 350, 351] {
            let mut calls = 0;
            let table = Table::collect(
                n,
                || false,
                |_, _| {
                    calls += 1;
                    Ok(None)
                },
            );
            assert_eq!(calls, n.clamp(0, 350));
            assert_eq!(table.truncated, matches!(n, -1 | 351));
        }
        assert!(Table::collect(1, || true, |_, _| unreachable!()).truncated);
        assert!(Table::collect(1, || false, |_, _| Err(())).truncated);
    }

    #[test]
    fn failed_reads_leave_the_next_control_at_the_same_index() {
        let read = |i, n| match i {
            0 => Ok(None),
            1 => Err(()),
            _ => Ok(Some(json!({"role":"AXButton","n":n}))),
        };
        assert!(!Table::collect(1, || false, read).truncated);
        let table = Table::collect(3, || false, read);
        assert!(table.truncated);
        assert_eq!(table.elements, vec![json!({"role":"AXButton","n":1})]);
    }

    #[test]
    fn extra_labels_do_not_displace_or_renumber_controls() {
        for count in [24, 25] {
            let table = Table::collect(
                count + 1,
                || false,
                |i, n| {
                    Ok(Some(
                        json!({"role": if i == count {"AXButton"} else {"AXStaticText"}, "n":n}),
                    ))
                },
            );
            assert_eq!(table.truncated, count > 24);
            assert_eq!(table.elements.len(), 25);
            assert_eq!(table.elements[0]["role"], "AXButton");
            for (i, item) in table.elements.iter().enumerate() {
                assert_eq!(item["n"], i + 1);
            }
        }
    }

    #[test]
    fn cached_tables_retain_completeness_only_while_valid() {
        let mut recent = Recent::default();
        assert!(recent.resolve("a", None).truncated);
        for truncated in [true, false] {
            recent.resolve(
                "a",
                Some(Table {
                    elements: vec![json!({"n":1})],
                    truncated,
                }),
            );
            let cached = recent.resolve("a", None);
            assert_eq!(cached.truncated, truncated);
            assert_eq!(cached.elements.len(), 1);
            assert!(recent.resolve("b", None).truncated);
        }
        recent.0.as_mut().unwrap().1 -= Duration::from_millis(500);
        assert!(recent.resolve("a", None).truncated);
        recent.resolve("a", Some(Table::unavailable()));
        assert!(recent.resolve("a", None).elements.is_empty());
        assert!(recent.resolve("a", None).truncated);
    }
}
