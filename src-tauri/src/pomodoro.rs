//! 番茄钟后端计时引擎（契约 `C-POMODORO@1` / `C-POMODORO-NOTIFY@1`）。
//!
//! # 设计要点
//! * **权威性**：计时状态只由后端持有，跨设置窗口开合存活（R2.5）；
//! * **单实例**：由 Tauri 托管 [`PomodoroEngine`]，同一时刻只有一条 tick 线程、一个状态机；
//! * **墙钟推进**：tick 线程每 250ms 唤醒一次，累计满 1s 才扣减一次，避免 `sleep(1s)`
//!   的累积漂移（非功能性验收：tick 误差 ≤ 1s/次）；
//! * **到点行为**：`work → break` / `break → work`，新阶段以停止态展示（默认不自动开始，
//!   决策 Q2），同时推送 `pomodoro-complete` 并弹系统通知；通知失败只降级、不影响计时。

use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_notification::NotificationExt;

/// 状态变化事件名（每 tick / 每次命令 / 阶段切换后推送）。
pub const EVENT_POMODORO_CHANGED: &str = "pomodoro-changed";
/// 阶段完成事件名（倒计时归零时推送）。
pub const EVENT_POMODORO_COMPLETE: &str = "pomodoro-complete";

/// 空闲阶段（尚未开始，remaining 为工作时长）。
const PHASE_IDLE: &str = "idle";
/// 工作阶段。
const PHASE_WORK: &str = "work";
/// 休息阶段。
const PHASE_BREAK: &str = "break";

/// 工作时长合法范围（分钟，含端点）。
const WORK_MIN: i64 = 1;
const WORK_MAX: i64 = 180;
/// 休息时长合法范围（分钟，含端点）。
const BREAK_MIN: i64 = 1;
const BREAK_MAX: i64 = 60;

/// 默认工作时长（分钟）。
pub const DEFAULT_WORK_MINUTES: i64 = 25;
/// 默认休息时长（分钟）。
pub const DEFAULT_BREAK_MINUTES: i64 = 5;

/// tick 轮询间隔：250ms 唤醒，累计满 1 秒才扣减。
const TICK_POLL: Duration = Duration::from_millis(250);

/// 对外暴露的番茄钟状态（命令返回 / 事件载荷）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PomodoroState {
    pub phase: String,
    pub running: bool,
    pub remaining_sec: i64,
    pub work_minutes: i64,
    pub break_minutes: i64,
}

/// 番茄钟时长配置（`C-CONFIG@2.pomodoro`）。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PomodoroConfigView {
    pub work_minutes: i64,
    pub break_minutes: i64,
}

/// 阶段完成事件载荷。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PomodoroComplete {
    pub finished_phase: String,
    pub next_phase: String,
    pub remaining_sec: i64,
}

/// 引擎内部可变状态（仅在锁内访问）。
struct Inner {
    phase: String,
    running: bool,
    remaining_sec: i64,
    work_minutes: i64,
    break_minutes: i64,
    /// 上一次 tick 的墙钟时间。暂停期间也持续推进，恢复时不会误扣。
    last_tick: Instant,
}

/// 后台番茄钟引擎。`Arc<Mutex<Inner>>` 由 Tauri 托管，并克隆给 tick 线程。
#[derive(Clone)]
pub struct PomodoroEngine {
    inner: Arc<Mutex<Inner>>,
}

impl PomodoroEngine {
    /// 以指定时长创建引擎（运行态从 `idle` 开始，`remaining = work * 60`）。
    pub fn new(work_minutes: i64, break_minutes: i64) -> Self {
        let work = clamp_work(work_minutes);
        let brk = clamp_break(break_minutes);
        Self {
            inner: Arc::new(Mutex::new(Inner {
                phase: PHASE_IDLE.to_string(),
                running: false,
                remaining_sec: work * 60,
                work_minutes: work,
                break_minutes: brk,
                last_tick: Instant::now(),
            })),
        }
    }

    /// 取锁；互斥锁中毒时复用内部值，避免一次 panic 让计时器永久不可用。
    fn lock(&self) -> MutexGuard<'_, Inner> {
        match self.inner.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// 当前状态快照。
    pub fn state(&self) -> PomodoroState {
        state_view(&self.lock())
    }

    /// 开始：`idle → work`；暂停态 → 继续；运行中 → 幂等。
    pub fn start(&self) -> PomodoroState {
        let mut guard = self.lock();
        if guard.phase == PHASE_IDLE {
            guard.phase = PHASE_WORK.to_string();
            guard.remaining_sec = guard.work_minutes * 60;
            guard.running = true;
        } else if guard.remaining_sec <= 0 {
            // 防御：阶段剩余为 0 时按该阶段初始时长重新开始
            guard.remaining_sec = phase_initial_sec(&guard.phase, &guard);
            guard.running = true;
        } else {
            guard.running = true;
        }
        state_view(&guard)
    }

    /// 暂停：`running → stopped`；其它状态幂等。
    pub fn pause(&self) -> PomodoroState {
        let mut guard = self.lock();
        guard.running = false;
        state_view(&guard)
    }

    /// 重置：回到 `idle`，`remaining = workMinutes * 60`，并停止计时。
    pub fn reset(&self) -> PomodoroState {
        let mut guard = self.lock();
        guard.phase = PHASE_IDLE.to_string();
        guard.running = false;
        guard.remaining_sec = guard.work_minutes * 60;
        state_view(&guard)
    }

    /// 应用新时长配置；若当前为 `idle`（或剩余为 0），同步刷新剩余秒数。
    pub fn update_config(&self, work_minutes: i64, break_minutes: i64) -> PomodoroState {
        let mut guard = self.lock();
        guard.work_minutes = clamp_work(work_minutes);
        guard.break_minutes = clamp_break(break_minutes);
        if guard.phase == PHASE_IDLE || guard.remaining_sec <= 0 {
            guard.phase = PHASE_IDLE.to_string();
            guard.running = false;
            guard.remaining_sec = guard.work_minutes * 60;
        }
        state_view(&guard)
    }
}

/// 状态视图构造（纯函数，便于单测）。
fn state_view(inner: &Inner) -> PomodoroState {
    PomodoroState {
        phase: inner.phase.clone(),
        running: inner.running,
        remaining_sec: inner.remaining_sec,
        work_minutes: inner.work_minutes,
        break_minutes: inner.break_minutes,
    }
}

/// 某阶段的初始秒数（`idle`/`work` → 工作时长，`break` → 休息时长）。
fn phase_initial_sec(phase: &str, inner: &Inner) -> i64 {
    if phase == PHASE_BREAK {
        inner.break_minutes * 60
    } else {
        inner.work_minutes * 60
    }
}

/// 阶段切换：`work → break`，其它（含 `break`）→ `work`。
fn next_phase_of(phase: &str) -> &'static str {
    if phase == PHASE_WORK {
        PHASE_BREAK
    } else {
        PHASE_WORK
    }
}

/// 钳制工作时长到合法区间。
fn clamp_work(value: i64) -> i64 {
    value.clamp(WORK_MIN, WORK_MAX)
}

/// 钳制休息时长到合法区间。
fn clamp_break(value: i64) -> i64 {
    value.clamp(BREAK_MIN, BREAK_MAX)
}

/// 工作时长是否合法（1–180 的整数，入参已为整数类型）。
pub fn is_valid_work(minutes: i64) -> bool {
    (WORK_MIN..=WORK_MAX).contains(&minutes)
}

/// 休息时长是否合法（1–60 的整数，入参已为整数类型）。
pub fn is_valid_break(minutes: i64) -> bool {
    (BREAK_MIN..=BREAK_MAX).contains(&minutes)
}

/// 启动后台 tick 线程（应用启动时调用一次；生命周期独立于任何窗口）。
pub fn spawn_ticker(app: AppHandle, engine: PomodoroEngine) {
    let inner = engine.inner.clone();
    thread::spawn(move || loop {
        thread::sleep(TICK_POLL);

        // 阶段切换 / 通知在锁外执行，避免持有锁期间做 I/O。
        let outcome = {
            let mut guard = match inner.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };

            let now = Instant::now();
            let elapsed = now.duration_since(guard.last_tick);
            let seconds = elapsed.as_secs() as i64;
            if seconds <= 0 {
                continue;
            }
            guard.last_tick += Duration::from_secs(seconds as u64);

            // 暂停 / idle：只推进墙钟基准，不扣减、不发事件。
            if !guard.running {
                continue;
            }

            let mut complete: Option<PomodoroComplete> = None;
            if guard.remaining_sec > seconds {
                guard.remaining_sec -= seconds;
            } else {
                // 归零：切到下一阶段，以停止态展示（Q2：不自动开始）。
                let finished_phase = guard.phase.clone();
                let next_phase = next_phase_of(&finished_phase).to_string();
                let remaining_sec = if next_phase == PHASE_BREAK {
                    guard.break_minutes * 60
                } else {
                    guard.work_minutes * 60
                };
                guard.phase = next_phase.clone();
                guard.remaining_sec = remaining_sec;
                guard.running = false;
                complete = Some(PomodoroComplete {
                    finished_phase,
                    next_phase,
                    remaining_sec,
                });
            }

            (state_view(&guard), complete, guard.break_minutes)
        };

        let (view, complete, break_minutes) = outcome;
        if let Some(event) = complete {
            let _ = app.emit(EVENT_POMODORO_COMPLETE, &event);
            notify_complete(&app, &event.finished_phase, break_minutes);
        }
        let _ = app.emit(EVENT_POMODORO_CHANGED, &view);
    });
}

/// 到点系统通知；权限被拒 / 插件不可用时仅记录并降级（R4.3）。
fn notify_complete(app: &AppHandle, finished_phase: &str, break_minutes: i64) {
    let body = if finished_phase == PHASE_WORK {
        format!("专注完成，休息一下吧（{break_minutes} 分钟）")
    } else {
        "休息结束，开始下一轮专注吧".to_string()
    };
    match app
        .notification()
        .builder()
        .title("番茄钟")
        .body(body)
        .show()
    {
        Ok(()) => {}
        // 通知内容不含任何密钥；失败不影响计时。
        Err(err) => eprintln!("[pomodoro] 系统通知发送失败（已降级）: {err}"),
    }
}

// ---------------------------------------------------------------------------
// IPC 命令（契约 C-POMODORO@1）
// ---------------------------------------------------------------------------

/// 读取当前番茄钟运行状态。
#[tauri::command]
pub fn get_pomodoro_state(engine: State<'_, PomodoroEngine>) -> PomodoroState {
    engine.state()
}

/// 读取番茄钟时长配置（真源为 `config.json.pomodoro`）。
#[tauri::command]
pub fn get_pomodoro_config(app: AppHandle) -> PomodoroConfigView {
    let (work_minutes, break_minutes) = crate::read_pomodoro_config(&app);
    PomodoroConfigView {
        work_minutes,
        break_minutes,
    }
}

/// 校验并持久化番茄钟时长；越界或保存失败返回 `false`（不改变运行状态）。
#[tauri::command]
pub fn set_pomodoro_config(
    app: AppHandle,
    engine: State<'_, PomodoroEngine>,
    work_minutes: i64,
    break_minutes: i64,
) -> bool {
    if !is_valid_work(work_minutes) || !is_valid_break(break_minutes) {
        return false;
    }
    if crate::write_pomodoro_config(&app, work_minutes, break_minutes).is_err() {
        return false;
    }
    let view = engine.update_config(work_minutes, break_minutes);
    let _ = app.emit(EVENT_POMODORO_CHANGED, &view);
    true
}

/// 开始 / 继续倒计时；返回新状态。
#[tauri::command]
pub fn pomodoro_start(app: AppHandle, engine: State<'_, PomodoroEngine>) -> PomodoroState {
    let view = engine.start();
    let _ = app.emit(EVENT_POMODORO_CHANGED, &view);
    view
}

/// 暂停倒计时；返回新状态。
#[tauri::command]
pub fn pomodoro_pause(app: AppHandle, engine: State<'_, PomodoroEngine>) -> PomodoroState {
    let view = engine.pause();
    let _ = app.emit(EVENT_POMODORO_CHANGED, &view);
    view
}

/// 重置计时器（回到 idle）；返回新状态。
#[tauri::command]
pub fn pomodoro_reset(app: AppHandle, engine: State<'_, PomodoroEngine>) -> PomodoroState {
    let view = engine.reset();
    let _ = app.emit(EVENT_POMODORO_CHANGED, &view);
    view
}

// ---------------------------------------------------------------------------
// 单元测试：状态机与纯函数（不启动线程 / 不触碰 Tauri 运行时）
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validity_ranges_are_inclusive() {
        assert!(is_valid_work(1));
        assert!(is_valid_work(180));
        assert!(!is_valid_work(0));
        assert!(!is_valid_work(181));
        assert!(is_valid_break(1));
        assert!(is_valid_break(60));
        assert!(!is_valid_break(0));
        assert!(!is_valid_break(61));
    }

    #[test]
    fn new_engine_starts_idle() {
        let engine = PomodoroEngine::new(25, 5);
        let state = engine.state();
        assert_eq!(state.phase, "idle");
        assert!(!state.running);
        assert_eq!(state.remaining_sec, 25 * 60);
        assert_eq!(state.work_minutes, 25);
        assert_eq!(state.break_minutes, 5);
    }

    #[test]
    fn start_pause_reset_transitions() {
        let engine = PomodoroEngine::new(25, 5);

        // idle → work(running)
        let started = engine.start();
        assert_eq!(started.phase, "work");
        assert!(started.running);
        assert_eq!(started.remaining_sec, 1500);

        // 运行中再次 start 幂等
        let again = engine.start();
        assert!(again.running);
        assert_eq!(again.remaining_sec, 1500);

        // pause
        let paused = engine.pause();
        assert!(!paused.running);
        assert_eq!(paused.phase, "work");
        // 暂停态再 pause 幂等
        assert!(!engine.pause().running);

        // reset → idle
        let reset = engine.reset();
        assert_eq!(reset.phase, "idle");
        assert!(!reset.running);
        assert_eq!(reset.remaining_sec, 1500);
    }

    #[test]
    fn update_config_refreshes_remaining_only_when_idle() {
        let engine = PomodoroEngine::new(25, 5);
        let updated = engine.update_config(50, 10);
        assert_eq!(updated.work_minutes, 50);
        assert_eq!(updated.break_minutes, 10);
        assert_eq!(updated.remaining_sec, 3000);

        // 非 idle 阶段（运行中）不重置剩余时间
        engine.start();
        let running = engine.update_config(50, 10);
        assert_eq!(running.phase, "work");
        assert!(running.running);
        assert_eq!(running.remaining_sec, 3000);
    }

    #[test]
    fn new_engine_clamps_invalid_config() {
        let engine = PomodoroEngine::new(999, 999);
        let state = engine.state();
        assert_eq!(state.work_minutes, 180);
        assert_eq!(state.break_minutes, 60);
        assert_eq!(state.remaining_sec, 180 * 60);
    }

    #[test]
    fn phase_switch_alternates() {
        assert_eq!(next_phase_of("work"), "break");
        assert_eq!(next_phase_of("break"), "work");
        assert_eq!(next_phase_of("idle"), "work");
    }
}