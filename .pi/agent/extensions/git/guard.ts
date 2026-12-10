const GIT_INVOCATION = /\bgit\b/;
const HTTP_URL = /https?:\/\//i;
const BYPASS_OPERATION = /\b(?:push|pull|fetch|ls-remote|set-url|insteadof)\b/i;
const AUTH_FAILURE = /Permission denied \(publickey\)|Too many authentication failures/i;
const NETWORK_OPERATION = /\bgit\b[^\n]*?\b(?:push|pull|fetch|ls-remote)\b/i;

export const BYPASS_REASON = [
	"pi git guardrail blocked this bash call before it ran.",
	"Repository pushes and pulls are authorized for the human only: they authenticate over SSH with the user's passphrase.",
	"Agent sessions do not use https remote URLs, gh, or ssh-to-https rewrites for this repository.",
	"Ask the user to run git push or git pull in their own terminal.",
].join(" ");

export const AUTH_NOTICE = [
	"pi git guardrail: this authentication failure is expected because the SSH key needs the user's passphrase and agent shells cannot answer it.",
	"Retrying over https, through gh, or after rewriting the remote is not authorized for this repository.",
	"Report this to the user and let them run the command in their terminal.",
].join(" ");

export function bypassReason(command: string): string | undefined {
	if (!GIT_INVOCATION.test(command)) return undefined;
	if (!HTTP_URL.test(command)) return undefined;
	if (!BYPASS_OPERATION.test(command)) return undefined;
	return BYPASS_REASON;
}

export function needsAuthNotice(command: string, output: string): boolean {
	if (!NETWORK_OPERATION.test(command)) return false;
	return AUTH_FAILURE.test(output);
}
