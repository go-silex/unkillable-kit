// Vitest 5.1 reserves one CPU by default in run mode. Use every available CPU in GitHub Actions only.
export const ciMaxWorkers = process.env.GITHUB_ACTIONS === 'true' ? '100%' : undefined
