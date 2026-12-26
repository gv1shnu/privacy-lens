const PRIVATE = /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|^KAGGLE|^PG|^GITHUB_|^ACTIONS_/i;

/** Browsers open untrusted pages, so they start without the job's credentials. */
export const browserEnv = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([name]) => !PRIVATE.test(name)));
