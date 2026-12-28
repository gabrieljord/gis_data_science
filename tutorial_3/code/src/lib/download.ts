/** Triggers a local browser download for exported data such as GeoJSON. */
export function triggerLocalDownload(content: BlobPart, fileName: string, mimeType: string): void {
	const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = fileName;
	document.body.appendChild(a);
	a.click();
	a.remove();
	setTimeout(() => URL.revokeObjectURL(url), 5000);
}
