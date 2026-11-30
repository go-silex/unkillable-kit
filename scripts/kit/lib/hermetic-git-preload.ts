import { isolateGitProcess } from './hermetic-git'

// Self-test entrypoints opt in before any fixture module can launch Git.
isolateGitProcess()
