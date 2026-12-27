//! A budget per machine (docs/design/sessions-plan.md, decision 20): at
//! most `BUDGET` of Sheepy's own calls at once to one machine, a quarter
//! of the 16 commands herdr-core runs there at once; its "16 execs are
//! running already" means try again shortly, never "failed".

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use tokio::sync::Semaphore;

/// Calls at once to one machine.
pub const BUDGET: usize = 4;

fn budget(machine: &str) -> Arc<Semaphore> {
    static BUDGETS: OnceLock<Mutex<HashMap<String, Arc<Semaphore>>>> = OnceLock::new();
    BUDGETS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .entry(machine.to_string())
        .or_insert_with(|| Arc::new(Semaphore::new(BUDGET)))
        .clone()
}

/// `f`, within `machine`'s budget; tried again (three times, waiting a
/// little longer each time) while herdr-core says it's busy there.
pub async fn within<T, F, Fut>(machine: &str, f: F) -> Result<T, String>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let permits = budget(machine);
    let mut tries = 0;
    loop {
        let permit = permits.acquire().await.map_err(|e| e.to_string())?;
        let out = f().await;
        drop(permit);
        match out {
            Err(e) if super::act::busy(&e) && tries < 3 => {
                tries += 1;
                tokio::time::sleep(std::time::Duration::from_millis(250 * tries)).await;
            }
            out => return out,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[tokio::test]
    async fn the_budget_holds_calls_to_a_machine_to_four_at_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let now = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..20 {
            let (now, most) = (now.clone(), most.clone());
            set.spawn(async move {
                within("budget-test", move || {
                    let (now, most) = (now.clone(), most.clone());
                    async move {
                        let n = now.fetch_add(1, Ordering::SeqCst) + 1;
                        most.fetch_max(n, Ordering::SeqCst);
                        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                        now.fetch_sub(1, Ordering::SeqCst);
                        Ok::<Vec<Value>, String>(vec![])
                    }
                })
                .await
            });
        }
        while set.join_next().await.is_some() {}
        assert_eq!(most.load(Ordering::SeqCst), BUDGET);
    }

    #[tokio::test]
    async fn busy_is_tried_again_and_other_errors_arent() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let tries = Arc::new(AtomicUsize::new(0));
        let t = tries.clone();
        let out = within("busy-test", move || {
            let t = t.clone();
            async move {
                if t.fetch_add(1, Ordering::SeqCst) < 2 {
                    Err::<Vec<Value>, _>("16 execs are running already on devdesk".to_string())
                } else {
                    Ok(vec![])
                }
            }
        })
        .await;
        assert_eq!((out, tries.load(Ordering::SeqCst)), (Ok(vec![]), 3));
        let tries = Arc::new(AtomicUsize::new(0));
        let t = tries.clone();
        let out = within("busy-test", move || {
            let t = t.clone();
            async move {
                t.fetch_add(1, Ordering::SeqCst);
                Err::<Vec<Value>, _>("devdesk is unreachable".to_string())
            }
        })
        .await;
        assert_eq!(
            (out, tries.load(Ordering::SeqCst)),
            (Err("devdesk is unreachable".into()), 1)
        );
    }
}
