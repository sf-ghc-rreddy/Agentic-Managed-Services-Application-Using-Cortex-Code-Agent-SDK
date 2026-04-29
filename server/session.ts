import snowflake from "snowflake-sdk";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "toml";

// Set SNOWFLAKE_CONNECTION to the name of your connection in ~/.snowflake/config.toml
// e.g. SNOWFLAKE_CONNECTION=my-connection npm run dev
export const CONNECTION = process.env.SNOWFLAKE_CONNECTION ?? "default";

let _connection: snowflake.Connection | null = null;
let _connectionCreatedAt = 0;

const MAX_CONN_AGE_MS = 100_000;

function getSnowflakeHome(): string {
  if (process.env.SNOWFLAKE_HOME) return process.env.SNOWFLAKE_HOME;
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "/root";
  return path.join(home, ".snowflake");
}

function getConnectionOptions(): snowflake.ConnectionOptions {
  const privateKeyPath =
    process.env.SNOWFLAKE_PRIVATE_KEY_PATH ?? "/run/secrets/private_key.pem";

  if (fs.existsSync(privateKeyPath)) {
    const privateKeyContent = fs.readFileSync(privateKeyPath, "utf-8");
    console.log(`[session] SPCS mode: JWT auth as ${process.env.SNOWFLAKE_USER}`);
    return {
      account: process.env.SNOWFLAKE_ACCOUNT!,
      username: process.env.SNOWFLAKE_USER!,
      authenticator: "SNOWFLAKE_JWT",
      privateKey: privateKeyContent,
      warehouse: process.env.SNOWFLAKE_WAREHOUSE ?? "COMPUTE_WH",
      database: "AGENCY_DB",
      schema: "PUBLIC",
    } as snowflake.ConnectionOptions;
  }

  const connectionName = CONNECTION;
  const snowflakeHome = getSnowflakeHome();
  const configPaths = [
    path.join(snowflakeHome, "config.toml"),
    path.join(snowflakeHome, "connections.toml"),
  ];

  for (const configPath of configPaths) {
    if (!fs.existsSync(configPath)) continue;
    let toml: Record<string, unknown>;
    try { toml = parseToml(fs.readFileSync(configPath, "utf-8")); }
    catch (e) { console.warn(`[session] Could not parse ${configPath}:`, (e as Error).message); continue; }
    const connections = toml.connections as Record<string, Record<string, string>> | undefined;
    const conn = connections?.[connectionName];
    if (!conn) continue;
    console.log(`[session] Local dev: using CLI connection '${connectionName}' from ${configPath}`);
    console.log(`[session] account=${conn.account} user=${conn.user} warehouse=${conn.warehouse}`);
    return {
      account: conn.account,
      username: conn.user,
      authenticator: ((conn.authenticator ?? "SNOWFLAKE") as string).toUpperCase(),
      password: conn.password,
      warehouse: conn.warehouse ?? "COMPUTE_WH",
      database: "AGENCY_DB",
      schema: "PUBLIC",
    } as snowflake.ConnectionOptions;
  }

  throw new Error(
    `[session] No CLI config found with connection '${connectionName}'. Checked: ${configPaths.join(", ")}`
  );
}

function getConnection(): Promise<snowflake.Connection> {
  const now = Date.now();
  if (_connection && now - _connectionCreatedAt > MAX_CONN_AGE_MS) {
    console.log("Recycling Snowflake connection (100s max age)");
    _connection = null;
  }
  if (_connection) return Promise.resolve(_connection);

  const opts = getConnectionOptions();
  const conn = snowflake.createConnection(opts);

  return new Promise((resolve, reject) => {
    conn.connect((err, c) => {
      if (err) {
        console.error("Snowflake connection error:", err.message);
        reject(err);
      } else {
        console.log("Snowflake connected as", opts.username, "→", opts.account);
        _connection = c;
        _connectionCreatedAt = Date.now();
        resolve(c);
      }
    });
  });
}

export async function runSQL(sql: string): Promise<Record<string, unknown>[]> {
  const conn = await getConnection();
  return new Promise((resolve, reject) => {
    conn.execute({
      sqlText: sql,
      complete: (err, _stmt, rows) => {
        if (err) {
          const msg = err.message ?? "";
          const isConnError =
            msg.includes("Network error") ||
            msg.includes("connection") ||
            msg.includes("socket");
          if (isConnError) {
            console.error("SQL connection error (resetting):", msg, "\nSQL:", sql.slice(0, 120));
            _connection = null;
          } else {
            console.error("SQL error:", msg, "\nSQL:", sql.slice(0, 120));
          }
          reject(err);
        } else {
          resolve((rows ?? []) as Record<string, unknown>[]);
        }
      },
    });
  });
}
