export function latch<T>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((yes) => {
		resolve = yes;
	});
	return { resolve, promise };
}
