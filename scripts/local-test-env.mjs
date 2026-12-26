// Never read a developer's credentials or accept a remote URL for smoke tests.
const port = process.env.WA_TEST_PORT
export const secret = process.env.WA_TEST_PASSWORD
if (!/^\d{1,5}$/.test(port ?? "") || !/^[a-f0-9]{64}$/.test(secret ?? ""))
  throw new Error("Start the isolated test worker with bun run test:local.")
export const root = "http://127.0.0.1:" + port
