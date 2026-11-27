/** The test database. Its name must end in _test (src/test/global-setup.ts). */
export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://test:test@localhost:54329/fw_test";
