import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeTargetDir } from '@playpilot/shared';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

export interface InitVaultOptions {
  force?: boolean;
  homeDir?: string;
  stateDir?: string;
}

export interface InitVaultResult {
  vaultDir: string;
  tsconfigPath: string;
}

/**
 * 在外部測試知識庫目錄建立極簡 tsconfig.json，
 * 讓編輯器與 TypeScript 能辨識 `@playpilot/test` 與 `@playwright/test` 型別，無需安裝 node_modules。
 */
export async function initTestVault(
  targetDir: string,
  options?: InitVaultOptions,
): Promise<InitVaultResult> {
  const guardOpts: { homeDir?: string; stateDir?: string } = {};
  if (options?.homeDir !== undefined) guardOpts.homeDir = options.homeDir;
  if (options?.stateDir !== undefined) guardOpts.stateDir = options.stateDir;
  const vaultDir = await assertSafeTargetDir(path.resolve(targetDir), guardOpts);
  await fs.mkdir(vaultDir, { recursive: true });

  const tsconfigPath = path.join(vaultDir, 'tsconfig.json');
  if (!options?.force) {
    try {
      await fs.access(tsconfigPath);
      throw new Error(`目錄已存在 ${tsconfigPath}；若要覆寫請加上 --force`);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw err;
      }
    }
  }

  const playpilotTypes = path.join(__dirname, 'index.d.ts');
  const playwrightPkgDir = path.dirname(require.resolve('@playwright/test/package.json'));
  const playwrightTypes = path.join(playwrightPkgDir, 'types', 'test.d.ts');

  const tsconfig = {
    compilerOptions: {
      target: 'ES2024',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      paths: {
        '@playpilot/test': [playpilotTypes],
        '@playwright/test': [playwrightTypes],
      },
    },
    include: ['**/*.spec.ts', '**/*.test.ts'],
  };

  await fs.writeFile(tsconfigPath, `${JSON.stringify(tsconfig, null, 2)}\n`, 'utf8');
  return { vaultDir, tsconfigPath };
}
