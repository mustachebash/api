// Exactly one plain address: no whitespace, commas, angle brackets or quotes
const SINGLE_EMAIL_PATTERN = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;

/**
 * Build a single recipient (`"First Last" <email>`) from user-supplied values.
 * Returns null when the email is not exactly one plain address, so nothing is sent.
 */
export function formatRecipient(firstName: string, lastName: string, email: string): string | null {
	const address = email.trim();
	if (!SINGLE_EMAIL_PATTERN.test(address)) return null;

	// Strip control characters and anything that could break out of the quoted display name
	const displayName = `${firstName} ${lastName}`
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f"\\<>]/g, '')
		.replace(/\s+/g, ' ')
		.trim();

	return displayName ? `"${displayName}" <${address}>` : address;
}
