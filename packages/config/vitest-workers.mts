// Vitest 5.1 reserves one CPU by default in run mode. Use every available CPU on GitHub Actions
// only so local shells exporting CI=true do not saturate the workstation.
export const ciMaxWorkers = process.env.GITHUB_ACTIONS === 'true' ? '100%' : undefined
