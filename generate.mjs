import { cp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const template = fileURLToPath(new URL('./template/', import.meta.url));
const [name, owner, destination, ...extra] = process.argv.slice(2);

async function main() {
  if (extra.length || !name || !owner || !destination) {
    throw new Error('Usage: node generate.mjs <service-name> <github-owner> <destination>');
  }
  if (name.length > 214 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    throw new Error('Service name must be 1-214 lowercase letters or digits separated by single hyphens');
  }
  if (owner.length > 39 || !/^[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*$/.test(owner)) {
    throw new Error('GitHub owner must be 1-39 letters or digits separated by single hyphens');
  }
  const target = resolve(destination);
  const parent = await realpath(dirname(target));
  const actualTarget = join(parent, basename(target));
  const fromTemplate = relative(await realpath(template), actualTarget);
  if (!fromTemplate || (!fromTemplate.startsWith(`..${sep}`) && fromTemplate !== '..')) {
    throw new Error('Destination must be outside the template');
  }
  await mkdir(actualTarget);
  try {
    await cp(template, actualTarget, {
      recursive: true,
      filter: (source) =>
        source !== join(template, 'src', 'contracts', 'generated') &&
        !['node_modules', 'dist', 'coverage', 'target', 'reports'].includes(basename(source)),
    });
    for (const file of ['package.json', 'package-lock.json']) {
      const path = join(actualTarget, file);
      const data = JSON.parse(await readFile(path, 'utf8'));
      data.name = name;
      if (file === 'package.json') data.author = owner;
      else data.packages[''].name = name;
      await writeFile(path, `${JSON.stringify(data, null, 2)}\n`);
    }
    console.log(`Generated ${name} in ${actualTarget}`);
  } catch (error) {
    await rm(actualTarget, { recursive: true, force: true });
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Generation failed');
  process.exitCode = 1;
});
