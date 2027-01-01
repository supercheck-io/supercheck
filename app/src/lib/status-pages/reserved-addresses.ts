/**
 * Names nobody can choose as the address of a status page, which is served as `<address>.<status page domain>`.
 * This is the one list. Add a host name here before creating its DNS record: a page that already uses a name added
 * later stops opening under it.
 */
const RESERVED = new Set(
  [
    // Host names in use or planned for Supercheck itself.
    "app www web docs doc api status staging stage demo qa test tests testing e2e-test e2e dev develop development preview sandbox canary beta alpha prod production live",
    "mail email smtp imap pop pop3 mx mta webmail autodiscover autoconfig newsletter dkim spf dmarc bounce",
    "cname ingress origin edge proxy gateway tunnel vpn ssh ftp sftp ns ns1 ns2 dns cdn static assets asset files media img image images s3 storage bucket download downloads",
    "db database postgres redis queue worker workers k8s kube cluster node server host localhost local internal intranet monitor monitoring grafana prometheus loki sentry logs metrics trace traces telemetry analytics events posthog",
    "mcp oauth sso saml auth webhook webhooks hooks callback recorder agent agents tools mobile ios android",
    "blog news changelog community forum forums help helpdesk kb wiki learn academy careers jobs press about contact shop store marketing go link links get try start",
    // Routes beside the pages themselves, under /status.
    "custom-domain unsubscribe verify",
    // Words that could make people trust a page too much.
    "login signin sign-in logon logout signup sign-up register account accounts my-account password reset recovery verification verified secure security safety trust official",
    "billing invoice invoices payment payments pay checkout subscription subscriptions subscribe refund refunds upgrade pricing plans wallet bank",
    "support customer-support service services admin administrator root superuser sysadmin webmaster postmaster hostmaster abuse noreply no-reply info sales legal terms privacy compliance gdpr dashboard console portal panel control team staff owner",
  ].flatMap((line) => line.split(" ")).map(plain),
);

/** "sign-in" and "signin2" read like "signin". */
function plain(name: string) {
  return name.replace(/-/g, "").replace(/\d+$/, "") || name;
}

export function isReservedAddress(address: string): boolean {
  return RESERVED.has(plain(address)) || plain(address).includes("supercheck");
}
