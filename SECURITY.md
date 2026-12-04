# Security policy

## Reporting a vulnerability

Please report a vulnerability privately, not in a public issue or pull request.

Use GitHub's private vulnerability reporting: on the repository, open the
**Security** tab and choose **Report a vulnerability**. Include what you found,
how to reproduce it, and what an attacker could do with it.

You will get an acknowledgement as soon as the maintainer can manage; this is a
one-person project, so please allow some days. We will work with you on a fix and
agree a disclosure date before anything is made public.

## Scope

In scope: the application code in this repository, its default configuration,
and the `Dockerfile`s and compose file in this repository.

Out of scope: a particular organisation's own deployment, its hosting or its
third-party accounts. Report those to that organisation.

## Supported versions

Only the latest commit on `main` is supported. Fixes are not back-ported.

## Handling member data

Harbour holds personal data. Never include real personal data in an issue, a
pull request or a test fixture; use synthetic data.
