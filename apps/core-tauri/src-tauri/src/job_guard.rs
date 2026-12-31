/// Windows Job Object wrapper ensuring all child processes (`zju-connect.exe`,
/// `node.exe`) are terminated by the OS kernel whenever the core process exits
/// or crashes — completely eliminating orphan processes.

#[cfg(windows)]
mod imp {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
    };

    pub struct ChildJobGuard {
        handle: HANDLE,
    }

    // HANDLE is thread-safe for AssignProcessToJobObject / CloseHandle.
    unsafe impl Send for ChildJobGuard {}
    unsafe impl Sync for ChildJobGuard {}

    impl ChildJobGuard {
        pub fn new() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(null(), null());
                if handle.is_null() {
                    return None;
                }
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_pid(&self, pid: u32) -> bool {
            unsafe {
                let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc_handle.is_null() {
                    return false;
                }
                let ok = AssignProcessToJobObject(self.handle, proc_handle) != 0;
                CloseHandle(proc_handle);
                ok
            }
        }
    }

    impl Drop for ChildJobGuard {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = null_mut();
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub struct ChildJobGuard;
    impl ChildJobGuard {
        pub fn new() -> Option<Self> {
            Some(Self)
        }
        pub fn assign_pid(&self, _pid: u32) -> bool {
            true
        }
    }
}

pub use imp::ChildJobGuard;
