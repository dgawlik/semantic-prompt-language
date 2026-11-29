use crate::catalog::SignatureCatalog;
use crate::schema::validate_json_against_schema;
use crate::trace::EffectOutcome;
use crate::value::{format_float_canonical, JsonValue, SplErrorValue};
use crate::vm::EffectDispatchResult;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

fn json_val_to_arg_string(val: &JsonValue) -> Option<String> {
    match val {
        JsonValue::Null => None,
        JsonValue::Bool(b) => Some(if *b { "true" } else { "false" }.into()),
        JsonValue::Int(i) => Some(i.to_string()),
        JsonValue::Float(f) => format_float_canonical(*f).ok(),
        JsonValue::String(s) => Some(s.clone()),
        _ => crate::value::canonical_json_stringify(val).ok(),
    }
}

pub fn render_argv_template(template: &[String], args: &BTreeMap<String, JsonValue>) -> Vec<String> {
    let mut out = Vec::new();
    for token in template {
        if let Some(inner) = token.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
            if !inner.contains('{') && !inner.contains('}') {
                if let Some(val) = args.get(inner).and_then(json_val_to_arg_string) {
                    out.push(val);
                }
                continue;
            }
        }

        // Inline placeholder substitution within token; skip entire token if any param is absent/null
        let mut rendered = String::new();
        let mut rest = token.as_str();
        let mut skip = false;
        while let Some(start) = rest.find("${") {
            rendered.push_str(&rest[..start]);
            let after = &rest[start + 2..];
            if let Some(end) = after.find('}') {
                let key = &after[..end];
                match args.get(key).and_then(json_val_to_arg_string) {
                    Some(v) => rendered.push_str(&v),
                    None => {
                        skip = true;
                        break;
                    }
                }
                rest = &after[end + 1..];
            } else {
                rendered.push_str(&rest[start..]);
                rest = "";
                break;
            }
        }
        if !skip {
            rendered.push_str(rest);
            out.push(rendered);
        }
    }
    out
}

pub struct ShellProfileAdapter {
    catalog: SignatureCatalog,
    mounts: BTreeMap<String, PathBuf>,
}

impl ShellProfileAdapter {
    pub fn new(catalog: SignatureCatalog, mounts: BTreeMap<String, PathBuf>) -> Self {
        Self { catalog, mounts }
    }

    pub async fn execute(
        &self,
        profile_name: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> EffectDispatchResult {
        let start = Instant::now();
        match self.execute_inner(profile_name, args).await {
            Ok(val) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Ok {
                        value: val,
                        decision_scores: None,
                        confidence: None,
                    },
                    non_normative_meta: Some(meta),
                }
            }
            Err(err) => {
                let mut meta = BTreeMap::new();
                meta.insert(
                    "latency_ms".into(),
                    JsonValue::Int(start.elapsed().as_millis() as i64),
                );
                EffectDispatchResult {
                    outcome: EffectOutcome::Error { error: err },
                    non_normative_meta: Some(meta),
                }
            }
        }
    }

    async fn execute_inner(
        &self,
        profile_name: &str,
        args: &BTreeMap<String, JsonValue>,
    ) -> Result<JsonValue, SplErrorValue> {
        let profile = self.catalog.shell_profiles.get(profile_name).ok_or_else(|| {
            SplErrorValue::new(
                "POLICY_DENIED",
                format!("Unknown shell profile '{profile_name}'"),
                false,
            )
        })?;

        validate_json_against_schema(&JsonValue::Object(args.clone()), &profile.params_schema, "$")
            .map_err(|m| SplErrorValue::new("INVALID_ARGUMENT", m, false))?;

        let cwd = self.mounts.get(&profile.cwd_root).ok_or_else(|| {
            SplErrorValue::new(
                "POLICY_DENIED",
                format!("Shell profile cwd_root '{}' is not mounted", profile.cwd_root),
                false,
            )
        })?;

        // §6.4 Direct exec without any shell interpreter
        let mut argv = profile.base_argv.clone();
        argv.extend(render_argv_template(&profile.argv_template, args));

        let mut cmd = Command::new(&profile.executable);
        cmd.args(&argv)
            .current_dir(cwd)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        for env_key in &profile.env_allowlist {
            if let Ok(val) = std::env::var(env_key) {
                cmd.env(env_key, val);
            }
        }

        #[cfg(unix)]
        unsafe {
            cmd.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }

        let mut child = cmd.spawn().map_err(|e| {
            SplErrorValue::new(
                "SHELL_ERROR",
                format!("Failed to spawn '{}': {e}", profile.executable),
                false,
            )
        })?;

        // Attach Windows Job Object so process tree is killed on timeout/drop
        #[cfg(windows)]
        let _job_guard = child.raw_handle().and_then(WindowsJobGuard::attach);

        #[cfg(unix)]
        let child_pid = child.id();

        let stdout_pipe = child.stdout.take();
        let stderr_pipe = child.stderr.take();
        let max_out = profile.max_stdout_bytes as usize;
        let max_err = profile.max_stderr_bytes as usize;

        let out_task = tokio::spawn(async move { drain_bounded(stdout_pipe, max_out).await });
        let err_task = tokio::spawn(async move { drain_bounded(stderr_pipe, max_err).await });

        let timeout_dur = Duration::from_millis(profile.timeout_ms);
        let status_res = tokio::time::timeout(timeout_dur, child.wait()).await;

        let status = match status_res {
            Ok(Ok(s)) => s,
            Ok(Err(e)) => {
                return Err(SplErrorValue::new(
                    "SHELL_ERROR",
                    format!("Wait error for shell profile '{profile_name}': {e}"),
                    false,
                ));
            }
            Err(_) => {
                // Timed out: kill entire process tree
                #[cfg(unix)]
                if let Some(pid) = child_pid {
                    unsafe {
                        libc::killpg(pid as i32, libc::SIGKILL);
                    }
                }
                #[cfg(windows)]
                if let Some(ref guard) = _job_guard {
                    guard.terminate();
                }
                let _ = child.kill().await;
                let _ = child.wait().await;
                return Err(SplErrorValue::new(
                    "SHELL_ERROR",
                    format!(
                        "Shell profile '{profile_name}' timed out after {}ms",
                        profile.timeout_ms
                    ),
                    true,
                ));
            }
        };

        let (stdout_bytes, out_trunc) = out_task.await.unwrap_or((Vec::new(), false));
        let (stderr_bytes, err_trunc) = err_task.await.unwrap_or((Vec::new(), false));

        let exit_code = status.code().unwrap_or(-1) as i64;
        let mut out = BTreeMap::new();
        out.insert("exit_code".into(), JsonValue::Int(exit_code));
        out.insert(
            "stderr".into(),
            JsonValue::String(String::from_utf8_lossy(&stderr_bytes).to_string()),
        );
        out.insert(
            "stdout".into(),
            JsonValue::String(String::from_utf8_lossy(&stdout_bytes).to_string()),
        );
        out.insert("truncated".into(), JsonValue::Bool(out_trunc || err_trunc));
        Ok(JsonValue::Object(out))
    }
}

async fn drain_bounded<R: tokio::io::AsyncRead + Unpin>(
    mut reader: Option<R>,
    max_bytes: usize,
) -> (Vec<u8>, bool) {
    let Some(ref mut r) = reader else {
        return (Vec::new(), false);
    };
    let mut captured = Vec::new();
    let mut truncated = false;
    let mut chunk = [0u8; 4096];
    loop {
        match r.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if captured.len() < max_bytes {
                    let take = (max_bytes - captured.len()).min(n);
                    captured.extend_from_slice(&chunk[..take]);
                    if take < n {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    (captured, truncated)
}

#[cfg(windows)]
struct WindowsJobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobGuard {}
#[cfg(windows)]
unsafe impl Sync for WindowsJobGuard {}

#[cfg(windows)]
impl WindowsJobGuard {
    fn attach(process_handle: *mut std::ffi::c_void) -> Option<Self> {
        use std::mem::size_of;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                CloseHandle(job);
                return None;
            }
            let assigned = AssignProcessToJobObject(job, process_handle);
            if assigned == 0 {
                // Process might already belong to an incompatible job on older Windows; fall back safely
                CloseHandle(job);
                return None;
            }
            Some(Self { handle: job })
        }
    }

    fn terminate(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            TerminateJobObject(self.handle, 1);
        }
    }
}

#[cfg(windows)]
impl Drop for WindowsJobGuard {
    fn drop(&mut self) {
        use windows_sys::Win32::Foundation::CloseHandle;
        unsafe {
            CloseHandle(self.handle);
        }
    }
}
