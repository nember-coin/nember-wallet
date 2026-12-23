# Security policy

## Reporting a problem

If you find a bug that could put coins, recovery words or users at risk,
please report it **privately**, not in a public issue, so it can be fixed
before it is used:

- on GitHub, open this repository's **Security** tab and choose
  **Report a vulnerability** (private vulnerability reporting);
- without a GitHub account, write to `contact@nember.org`. Please say only
  what the problem is about and leave the details for the reply.

Please include what you found, how to reproduce it, and which version and
browser you used. A maintainer will answer as soon as they can. Once a fix is
released, the problem and the fix are described in public, and the reporter
is credited if they wish.

Examples of what matters most: a way to read the recovery words or the
password, to change where a payment goes or how much it sends, to make a
lying server's coins look confirmed and spendable, or to run code in the
wallet page.

## Severity and disclosure

- **Critical:** theft of coins or recovery words, or code running in the
  wallet page.
- **High:** a payment that differs from what the person confirmed, or a
  server that can make false coins look spendable.
- **Medium:** needs unusual settings or access to the unlocked device.
- **Low:** hard to exploit, or minor impact.

Details stay private until a fixed version is released and served. They are
then published 14 days after the fix (at least 14 days for High and
Critical).

Nember is a small volunteer project. There is no paid bug bounty at the
moment; if that changes, it will be announced here.
