process.env.TZ = 'UTC';

module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testPathIgnorePatterns: [
    '<rootDir>/__tests__/fixture/',
    '<rootDir>/__tests__/helpers.ts',
  ],
  // Puppeteer 25 and its runtime dependencies ship as ESM only. Node loads
  // them from the compiled CommonJS through require(esm), but Jest's module
  // system cannot, so compile them to CommonJS for the tests.
  transform: {
    '^.+\\.tsx?$': 'ts-jest',
    '^.+\\.js$': [
      'babel-jest',
      { plugins: ['@babel/plugin-transform-modules-commonjs'] },
    ],
  },
  transformIgnorePatterns: [
    '/node_modules/(?!(puppeteer|puppeteer-core|@puppeteer/browsers|chromium-bidi|modern-tar|content-disposition)/)',
  ],
  testTimeout: 20000,
};
