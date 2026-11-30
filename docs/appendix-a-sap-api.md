# Appendix A: SAP Integration Suite API findings (from spike M0)

Observed on a trial tenant (`*.integrationsuite-trial.cfapps.us10-001.hana.ondemand.com`), Oct 2026.
All calls are same-origin from the page, using the user's session cookies. Base URL = `document.baseURI` (`https://<host>/`).

## Page
- XSD view path: `/shell/design/contentpackage/<package>/integrationflows/<flow>/resources/xsd/<file>.xsd`
- The page is a single-page app; navigation does not reload.
- SAP's own XSD editor logs `The resource type is not allowed for Auto Save`: XSD edits are explicit (OK button), not drafts.

## Name to id resolution
| Purpose | Call |
|---|---|
| Package id | `GET odata/1.0/workspace.svc/ContentEntities.ContentPackages('<pkg>')?$format=json` -> `d.reg_id` |
| Flow (artifact) id | `GET odata/1.0/workspace.svc/ContentEntities.ContentPackages('<pkg>')/Artifacts?$format=json` -> `d.results[]` where `Name == <flow>` and `Type == 'IFlow'` -> `reg_id` |

## Read
`GET api/1.0/workspace/{pkgId}/artifacts/{artId}/entities/{artId}/resource/{file}?resourceLocation=xsd&resourcePersistenceType=DEFAULT&artifactType=IFlow&action=edit`
-> `200 {"content": "<xml text>"}`. Headers used by SAP: `Accept: application/json`, `X-Requested-With: XMLHttpRequest`. No ETag/version in the body.

## Write
`PUT api/1.0/workspace/{pkgId}/artifacts/{artId}/entities/{artId}/resource/{file}` (no query string)
Headers: `Content-Type: application/json`, `X-CSRF-Token: <token>`, `X-Requested-With: XMLHttpRequest`
Body: `{"content": "<xml text>", "fileName": "<file>", "resourceLocation": "xsd"}` -> `200 {"content": ...}` (echo).
The write is persisted immediately: resource size reported by the resource list went 1223 -> 1312 bytes right after the PUT. Saving the integration flow afterwards (`PUT .../iflows/<flow>`) sends only the diagram model, not resources.

## CSRF
`GET api/1.0/workspace/{pkgId}/artifacts/{artId}/entities/{artId}/resource?artifactType=IFlow&profile=iflmap&action=edit` with header `X-CSRF-Token: Fetch` -> response header `x-csrf-token` (44 chars).

## Lock / edit mode
`GET api/1.0/contentpackage/{pkgId}/artifacts?$resourceinfo=true` -> `[{ id, name, type, resourceState, lockInfo: { isLocked, lockedBy, lockedTime, isCurrentUserHasLock, isCurrentSessionHasLock, isResourceEditOpted } }]`
In edit mode (after clicking Edit on the flow) `isLocked` and `isCurrentUserHasLock` were both `true`.

Note: the SAP page sends `x-navcontext-header: Integration` on this call; the adapter does too. If the lock info cannot be read, the adapter falls back to SAP's own editor state (a visible, enabled `*resourceOkBtn`, shown only in edit mode) and otherwise stays read-only, reporting what the server returned.

## Conflict detection
No server version exists, so the adapter compares the content re-read just before the PUT with the content loaded when the editor opened. A small race window remains between that read and the PUT.

## Still unverified (confirm on a tenant)
1. Display mode really reports `isLocked: false` (the adapter treats "not locked" as "not in edit mode").
2. A different user's lock reports `isCurrentUserHasLock: false` with `lockedBy` set.
3. Non-trial (Cloud Foundry production) tenants use the same paths.
