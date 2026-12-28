/** Test cleanup: SIGKILL a detached fixture's process group; a group that already exited is fine. */
export function killFixtureGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}
