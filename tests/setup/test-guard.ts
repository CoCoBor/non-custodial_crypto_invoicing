import { fakeAppEnv } from "../helpers/fake-env.js";

// WHY: loaded with --import before any test: tests delete data, so never read the real .env or a non-_test database.
process.env.DOTENV_CONFIG_PATH = "/dev/null";
process.env.NODE_ENV = "test";

const databaseName = process.env.MONGODB_DATABASE;

if (databaseName !== undefined && !databaseName.endsWith("_test")) {
  process.stderr.write(
    `Refusing to run tests: MONGODB_DATABASE is "${databaseName}". ` +
      `A test database name must end in "_test".\n`,
  );
  process.exit(1);
}

for (const [name, value] of Object.entries(fakeAppEnv())) {
  process.env[name] ??= value;
}
