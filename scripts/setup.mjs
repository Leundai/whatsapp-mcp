// First install only. The default path bundles locally and cannot deploy.
// Keep subprocess output private. Wrangler may include identity, URLs or tokens.
import { randomBytes } from "node:crypto"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"
import { verifyDeployment } from "./check-deployment.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const localConfig = "wrangler.local.jsonc"
const button = "https://deploy.workers.cloudflare.com/?url=https://github.com/Leundai/whatsapp-mcp"
const secret = () => randomBytes(32).toString("hex")
const newFile = { flag: "wx", mode: 0o600 }
const help = [
  "bun run setup                       Check the build, with no cloud changes",
  "bun run setup --local               Also create a local-only .dev.vars",
  "bun run setup --deploy [--name N]   Create a fresh Worker on an authorized account",
  "bun run setup --json                Print a machine-readable result in any mode",
  "bun run check:deployment URL        Check a deployment without signing in",
].join("\n")

class SetupError extends Error {}
function stop(message) {
  throw new SetupError(message)
}

function wrangler(args, accountId) {
  const cli = join(root, "node_modules/wrangler/bin/wrangler.js")
  if (!existsSync(cli)) stop("Install dependencies first with bun install --frozen-lockfile.")
  const p = spawnSync("node", [cli, ...args], {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      NO_COLOR: "1",
      CI: "true",
    },
  })
  if (p.error)
    stop("Could not start Wrangler. Install Node.js 22.19+ and run bun install --frozen-lockfile.")
  return { ok: p.status === 0, output: p.stdout, diagnostic: p.stderr }
}

export function chooseAccount(info, requested) {
  const accounts = info?.accounts ?? []
  if (!info?.loggedIn) stop("Sign in with bun run wrangler login and try again.")
  const id = requested || (accounts.length === 1 && accounts[0].id)
  if (!id || !/^[a-f\d]{32}$/i.test(id) || !accounts.some((a) => a.id === id))
    stop(
      "Select one of your accounts by setting CLOUDFLARE_ACCOUNT_ID locally. Use bun run wrangler whoami to check membership privately.",
    )
  return id
}

export function checkFreshName(check) {
  if (check.ok)
    stop("A Worker already uses that name. Choose a different name or follow the upgrade guide.")
  if (!/\[code: (?:10007|10090)\]/.test(check.diagnostic))
    stop(
      "Cannot verify that the Worker name is unused. Check account and Workers read access. Nothing was uploaded.",
    )
}

export function publicConfig(config, name, accountId) {
  if (!/^[a-z][a-z0-9-]{0,61}[a-z0-9]$/.test(name))
    stop("Use a 2–63 character Worker name with lowercase letters, numbers and hyphens.")
  if (
    config.account_id ||
    config.kv_namespaces?.length !== 1 ||
    config.kv_namespaces[0].binding !== "OAUTH_KV" ||
    config.kv_namespaces[0].id ||
    config.kv_namespaces[0].remote ||
    config.workers_dev !== true ||
    config.routes ||
    config.route ||
    config.vars?.AUTH_MODE !== "oauth" ||
    config.vars?.WEBHOOK_TOOLS !== "off" ||
    Object.hasOwn(config.vars, "SECRET")
  )
    stop(
      "This setup expects the clean template. Use the upgrade instructions for an existing installation.",
    )
  return { ...config, name, account_id: accountId }
}

export async function setup(
  options,
  run = wrangler,
  cwd = root,
  home = homedir(),
  account = process.env.CLOUDFLARE_ACCOUNT_ID,
  verify = verifyDeployment,
) {
  if (options.deploy && options.local) stop("Choose either local setup or a new deployment.")
  if (options.name && !options.deploy) stop("Use --name with --deploy only.")
  const configPath = join(cwd, localConfig)
  if (options.deploy && existsSync(configPath))
    stop(
      "This checkout already has a deployment config. Inspect wrangler.local.jsonc and follow the upgrade guide.",
    )
  const dry = run(["deploy", "--dry-run", "--no-autoconfig", "--config", "wrangler.jsonc"])
  if (!dry.ok)
    stop(
      "Build check failed. Run bun run wrangler deploy --dry-run locally for details. Check Node.js 22.19+ and the lockfile.",
    )
  if (options.local) {
    const file = join(cwd, ".dev.vars")
    if (existsSync(file)) stop("Keeping the existing .dev.vars. Use bun run dev to start it.")
    writeFileSync(file, "SECRET=" + secret() + "\n", newFile)
    return {
      status: "local",
      next: "Run bun run dev and open /accounts/personal on the local URL. Only the owner should open .dev.vars to read the local password. Use bun run test:local for a simulated phone.",
    }
  }
  if (!options.deploy)
    return {
      status: "build_verified",
      deployButton: button,
      next: "Nothing deployed. Choose the button, bun run setup --local, or an authorized first install with bun run setup --deploy.",
    }
  const name = options.name ?? "whatsapp-mcp-" + randomBytes(4).toString("hex")
  const template = Bun.JSONC.parse(await Bun.file(join(cwd, "wrangler.jsonc")).text())
  const who = run(["whoami", "--json"])
  if (!who.ok)
    stop("Sign in with bun run wrangler login. The owner should complete authentication privately.")
  const id = chooseAccount(JSON.parse(who.output), account)
  const config = publicConfig(template, name, id)
  checkFreshName(run(["deployments", "list", "--name", name, "--json"], id))
  const folder = join(home, ".config", "whatsapp-mcp")
  const passwordFile = join(folder, name + ".secret.json")
  if (existsSync(passwordFile))
    stop("A saved password already uses that Worker name. Choose a fresh name.")
  mkdirSync(folder, { mode: 0o700, recursive: true })
  writeFileSync(passwordFile, JSON.stringify({ SECRET: secret() }) + "\n", newFile)
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", newFile)
  const ownerHint = "~/.config/whatsapp-mcp/" + name + ".secret.json"
  const uploaded = run(
    [
      "deploy",
      "--config",
      localConfig,
      "--no-autoconfig",
      "--keep-vars",
      "--strict",
      "--secrets-file",
      passwordFile,
    ],
    id,
  )
  if (!uploaded.ok)
    stop(
      "Deployment was not confirmed. Keep wrangler.local.jsonc and " +
        ownerHint +
        ". Inspect Cloudflare before retrying. See docs/setup.md.",
    )
  const url = uploaded.output.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev\b/)?.[0]
  const owner =
    "The owner can open " +
    ownerHint +
    " privately and save SECRET in a password manager. Never paste it into chat."
  if (!url || !url.startsWith("https://" + name + "."))
    return {
      status: "deployed_unverified",
      name,
      owner,
      next: "Find this Worker in Cloudflare and run bun run check:deployment with its workers.dev URL.",
    }
  try {
    return { ...(await verify(url)), name, owner }
  } catch {
    return {
      status: "deployed_unverified",
      name,
      owner,
      next: "Wait for DNS and run bun run check:deployment " + url + " before pairing.",
    }
  }
}

if (import.meta.main) {
  let json = false
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: {
        json: { type: "boolean" },
        deploy: { type: "boolean" },
        local: { type: "boolean" },
        name: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    })
    json = !!values.json
    if (values.help) console.log(help)
    else {
      const result = await setup(values)
      console.log(
        json
          ? JSON.stringify(result)
          : Object.entries(result)
              .map(([key, value]) => key + "  " + value)
              .join("\n"),
      )
      if (result.status === "deployed_unverified") process.exitCode = 2
    }
  } catch (error) {
    const reason =
      error instanceof SetupError
        ? error.message
        : "Could not finish setup. Check local file permissions, options and account access. No credentials were printed."
    console.error(json ? JSON.stringify({ status: "stopped", reason }) : reason + "\n\n" + help)
    process.exitCode = 1
  }
}
