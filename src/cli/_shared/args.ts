/**
 * Tiny argv helpers shared by `init`, `doctor`, `status`. Intentionally
 * dependency-free — orcha avoids pulling a flag parser for three subcommands.
 */

export function hasFlag(args: string[], ...names: string[]): boolean {
	return args.some((a) => names.includes(a));
}

export function flagValue(args: string[], name: string): string | undefined {
	const i = args.indexOf(name);
	if (i >= 0 && i + 1 < args.length) return args[i + 1];
	const eq = args.find((a) => a.startsWith(`${name}=`));
	if (eq) return eq.slice(name.length + 1);
	return undefined;
}
