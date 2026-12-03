# Security Policy

## Supported versions

While `reeval` is pre-1.0, security fixes target `main` and the latest minor release. Upgrade to the latest published version before reporting an issue where possible.

## Reporting a vulnerability

Do not open a public GitHub issue, pull request, or comment for a security vulnerability.

Send reports privately by email to [oss@invertase.io](mailto:oss@invertase.io) with `[SECURITY] reeval:` in the subject line.

Include as much of the following as you can:

- The affected `reeval` version (or commit SHA) and runtime environment (OS, Node.js version, sandbox runtime).
- The component involved (for example, egress gateway, credential brokering, sandbox adapter, secret masking, archive handling, or CLI).
- Step-by-step reproduction instructions or a minimal proof of concept.
- Potential impact and any suggested remediation.

## Scope

Reports are especially welcome for issues affecting:

- **Credential handling and brokering:** API keys or configured secrets leaking into sandboxes, trajectories, run records, debug logs, or `reeval report` bundles.
- **Egress and network policy:** bypasses of configured egress restrictions or host allowlists.
- **Sandbox isolation and execution:** command injection, path traversal, or archive extraction flaws in sandbox or bundle handling.
- **Secret masking and redaction:** sensitive values escaping redaction in persisted artifacts or terminal output.

Vulnerabilities solely within third-party coding-agent CLIs, model providers, or container runtimes should be reported to their respective vendors. If `reeval`'s integration, defaults, or wrapper introduces or amplifies the exposure, please report it here as well.

## Response and disclosure

- We aim to acknowledge reports within 3 business days and follow up with an initial assessment once reproduced.
- We coordinate disclosure with the reporter and aim to release a fix before publishing advisory details.
