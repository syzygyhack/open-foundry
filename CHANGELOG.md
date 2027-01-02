# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the project is pre-1.0, minor versions may contain breaking changes; these
are called out under **Breaking changes**.

## [Unreleased]

### Breaking changes

- **Permissions are checked in PostgreSQL. OpenFGA is not needed any more,** once the first start has brought over what it holds. Before that start, stop every gateway of v0.4 and
  make a backup; start one gateway first, and read the table `access.import_report`, which lists what could not be brought over with certainty. In production the gateway does not start on a database of v0.4
  without `OPENFGA_URL` and `OPENFGA_STORE_ID`; after it they can go. See "Upgrading from v0.4" in `deploy/README.md`. What changes for users:
  - **Access through a link begins and ends with the link.** Where OpenFGA had missed a discharge or a move, somebody gains or loses access now.
  - **A field that holds an ID gives access** if a relation stands on it, as in the supply chain pack: whoever may see a supplier may see its orders.
  - **A grant counts in one tenant.** If two tenants have an object with the same ID, nobody can tell which of them a grant of v0.4 was for, and it has to be given again.
- **OpenFGA is no longer in the Compose stack, and the chart does not ask for it.** `deploy/docker-compose.import-v0.4.yaml` starts it once more for the first start on a database of v0.4. In the chart,
  `authz.openfga` is for that start only. For a new database, or after it, `storeId` can be empty. `deploy/init-services.sh` and `deploy/openfga-model.json` are gone: a new stack needs no step after `docker compose up`.
- **A recorded refusal wins over the exemption from consent.** With `CONSENT_DIRECT_CARE_EXEMPTION`, staff with a permission for a patient who had refused still saw them.
- **A record that a link makes one about a person needs their consent,** where the type of the link says so with `aboutSubject`. In the shipped packs there is none.
- **An object that does not exist is a 403,** as one that the caller may not see. Whoever once had a grant on an object that is gone got a 404. In development mode, asking for it by its ID is a 404 as before.
- **Development mode needs PostgreSQL,** with `POSTGRES_URL`. The Compose stack sets it. The storage in memory is for tests.
- **A grant is for one user.** `user:*`, `user:` without an ID, and a user such as `ward:w1#assigned` are a `VALIDATION_ERROR`.
- **The table `consent.opt_outs` is gone.** What was in it is in `access.opt_outs`, with the type of the person in `subject_type`.
- **Three error codes that nothing gives any more are gone:** `AGGREGATE_TOO_LARGE`, `CONSENT_UNKNOWN` and `CONSENT_NOT_CONFIGURED`.
- **`totalCount` of a list of objects or links is exact up to 10,000, and null above,** in GraphQL and REST. To count all that somebody may see took many seconds in a large database. Use `hasNextPage` to know whether there is more. FHIR leaves `total` out then.
  GraphQL only counts if the query asks for `totalCount`.
- **A GraphQL field that leads to many is a connection,** such as `Ward.patients` or `Patient.admissions`: ask for `patients(first: 50, after: "...") { edges { node { name } } pageInfo { hasNextPage endCursor } totalCount }`. It gives 20 if nothing is
  said and at most 100 at once. Before, it was a list that stopped at 1,000 without a word. A cursor is for one field of one object.
- **Cursors of lists in GraphQL are new.** One of v0.4 is refused, as is one of a list with another filter or order. `last` and `before` now work, and were ignored; together with `first` or `after` they are refused, and so is a negative number.
- **What has no value comes last in every list,** also if it is sorted in descending order. Nothing can be sorted by a list, or by a field of the type `JSON` or `GeoPoint`.
- **A read about a person fails if it cannot be audited,** as when the disk of the database is full. The audit now grows with each read: about 2 KB for a page of 20 patients. Nothing takes old records away.
- **New audit records hold no values.** `audit.audit_records` has the columns `tenant_id`, `pack`, `pack_version`, `changes` and `code`: `changes` has the versions before and
  after, and the names of the fields that were written. The history has the values. `before`, `after` and `denialReason` are no longer in `detail`, nor are
  evidence of consent and texts of errors, which are in the log. Old records stay as they are; those of actions that changed something get their tenant. "Reading the Audit" in `deploy/README.md` has all columns.
- **The database refuses to change or delete an audit record.** A job that deletes old ones has to remove the triggers first.
- **Money is a `Decimal` in the shipped packs:** `amount` of `Transaction`, `SuspiciousActivityReport` and `FileReport`, and `unitCost` of
  `PurchaseOrder`, `SuppliesProduct` and `CreateOrder`. Clients send and get it as text, `"10.50"`, and a number without quotes is refused. The first start
  converts what is stored. It does not start if a number has more than 9 digits after the point, such as 0.30000000000000004, or is 2^53 or more; see
  "Money" in `docs/external-domain-packs.md`. Both packs have the version 0.2.0. Saved sets that
  compare an amount are changed with it.
- **A `Date` comes back as `1990-07-02`,** as the OpenAPI document says. It was `1990-07-02T00:00:00.000Z`, and the day before if the gateway
  ran in a time zone ahead of UTC, such as British summer time. A `Duration` comes back as `PT1H30M` and a `GeoPoint` as
  `{ "lat": 51.5, "lon": -0.13 }`; they were an object with `hours` and `minutes`, and a text. What is stored has not changed.
- **`Date`, `DateTime`, `Duration`, `GeoPoint` and `URI` are checked,** in parameters, in what is stored and in filters. PostgreSQL read
  `02/03/1990` as the 3rd of February, and took `tomorrow` and `now`. A day is written `2026-01-31`, a time with its zone,
  `2026-01-31T10:00:00Z` or `+01:00`, a duration `P1DT2H`, and a place with `lat` and `lon` in degrees. Check clients that send times without a zone.
  A `GeoPoint` cannot be compared in a filter, only asked whether it is there, nor can it be grouped by; GraphQL no longer offers the filter.
- **`sum`, `avg`, `min` and `max` need a number.** Of a `Date` or `DateTime`, `min` and `max` gave a number of milliseconds, and of a text an error of the database.
- **`odl apply` and `odl rollback` are gone.** They worked on a registry in memory, and changed nothing.
- **v0.4 does not start on a database that this release has used.** Make a backup before you upgrade.
- **The gateway runs in production mode unless `NODE_ENV` is `development`.** Without the setting, or
  with another value such as `staging`, it was in development mode: no login was needed, every permission was
  granted, and with `POSTGRES_URL` set that was the real database. The Compose stack and
  the chart set it, so they are not affected. If you run the image in another way, set it, and see *Security* below.
- **In production `DOMAIN_PACKS` is required,** in the chart `domainPacks`. Without a name, every pack in the image was
  loaded. The `version` of a pack in the chart is gone; nothing read it.
- **Consent can only be recorded for somebody who exists.** An ID that the tenant does not have is a 404 (`OBJECT_NOT_FOUND`). A mistyped one was accepted, so that the
  refusal of a patient was lost and nobody was told.
- **A consent request has to state its `decision`,** `GRANT` or `DENY`. In GraphQL it is the enum
  `ConsentDecision`: a variable for it alone is a `ConsentDecision!`, and it is written without quotes in a query.
- **A filter on a field that refers to an object takes an ID:** `purchaseOrders(filter: { supplier: { eq: "..." } })`. It
  had the fields of the supplier, which did nothing: every order came back.
- **A filter that cannot be understood in full is refused** with `INVALID_FILTER`, in GraphQL, REST and saved
  sets: an unknown or missing `operator`, `and` beside `or`, `exists` with anything but `true` or `false`, an operator whose value is `null`, and in GraphQL a field without any operator, as when its variable was left out. See *Fixed*. To find
  what has no value in REST, state it: `{ "field": "x", "operator": "eq", "value": null }`. In GraphQL leave
  the condition out if there is nothing to compare with.
- **A saved set is refused when it is saved** if it names a type, field or function that does not exist, or if its `limit` is
  not a whole number above 0. One that was saved before is refused when it is run, as far as its filter is wrong.
- **Over REST an action that is refused no longer answers 200.** The body is the same, with `success: false`. The
  status is 403 without permission or consent, 409 if the state of the data does not allow it, and 422 if a parameter or value is wrong.
  An action that broke off through a fault of the platform answers 500, or 504 if it took too long, and has written nothing. A client that throws away the body of an answer that is not 200 has to read it.
- **Every other error has one form,** `{ "error": { code, category, message, retryable, details, traceId, timestamp } }`. Those for a login
  and for too many requests lacked most of it, the CDM API had numbers for codes (in GraphQL `CDM_403` and the like), and a body that is not JSON, or an
  address that does not exist, got a page of HTML.
- **Two codes are gone.** A field that is hidden from the caller gives `FORBIDDEN` everywhere; REST said `ACCESS_DENIED` in lists, search and
  saved sets. A saved set whose type no pack has any more gives `TYPE_NOT_FOUND` with 404, not `SCHEMA_TYPE_NOT_FOUND` with 500. The specification lists all codes (section 8.8).
- **`CARDINALITY_VIOLATION` always has the category `conflict`.** From the engine it was `validation`.
- **Lists have the right plural:** `/api/v1/facilities` and `facilities` in place of `facilitys`, with `searchFacilities` and
  `facilitiesChanged`; `staffMembers` in place of `staffs`. If a type of your own pack ends in a consonant and `y`, or in `s`, `x`, `z`, `ch` or `sh`, or declares a
  `plural`, its names change too. The old names are not kept.
- **Six GraphQL types that no query used are gone:** those for bulk actions, which do not exist.
- **The OpenAPI document says what the gateway does.** Left out are `sort` and `order` of lists, which nothing read, and IDs are texts, not
  UUIDs. New are saved sets, the `direction` of links, the form of every answer, and what can go wrong. Aggregates are a `POST`, as they always
  were. Clients that were generated from the old document have to be generated again.
- **`availableTools` states the real permissions:** those of the pack, such as `patient:can_admit`, in place of a made-up `action:AdmitPatient`. The new
  `requiredRoles` lists the roles of which the caller needs one. Enums, lists and dates are described as such.
- **`direction` of a list of links is `outbound` or `inbound`;** anything else is refused.
- **A link needs permission for both its ends.** Somebody who could see a ward got every admission to it, with date and reason, also of patients whom they
  may not see. Such links are left out in REST, in GraphQL fields that give links, and in the Encounters of FHIR and CDM. Check who sees a ward
  if somebody misses the stays of their patients.
- **A GraphQL field that leads to one object is null if consent withholds it,** such as `patient` of a bed. It gave the ID, with `_consentRestricted`. Whoever asks
  for the object by its ID is still told.
- **A list of links takes only the types of links that the object has, in the direction that is asked for;** others give `TYPE_NOT_FOUND` with 404.
  `/wards/{id}/links/AdmittedTo` without `direction=inbound` gave an empty list. See *Security*.
- **A count over nothing is 0** for everybody, and `sum`, `avg`, `min` and `max` are null. Somebody without permission for any object got no groups at all. Such a caller
  also gets the errors of a wrong request now, and not an empty answer. An aggregate without any field, or with a function that does not exist, is a 400; it was a 500.
- **Changing or deleting a private saved set of somebody else is a 404,** as for one that does not exist. It was a 403.
- **`total` of a FHIR search counts all patients that match,** not only the 100 that are given.
- **The users of a tenant no longer share a limit of 1,000 requests a minute,** which was too few for a hospital. Set
  `RATE_LIMIT_TENANT` if you want one.
- **A tenant claim that holds anything but text or a number is refused;** `null` is the same as no claim, as before. A group was read as the tenant `[object Object]`, the same
  for everybody, and a list as its values with commas.
- **`GET /admin/packs` needs a login with the role `admin`.** It answered anybody.
- **An action is refused if a rule in it cannot be evaluated.** An effect whose
  `condition` failed to evaluate was skipped while the rest was applied, and a
  `@constraint` that failed was only logged. Both now fail the action, as a
  precondition always did, and so does an answer other than true or false. The
  shipped packs need no change. A link the object does not have, a field left out
  and an optional parameter left out are now `null` to rules, also as `params.x`,
  and `has()` is false for anything null.
- **An action that changes an object leaves a field alone if its parameter was left
  out.** It used to empty the field, so leaving out `notes` erased the notes. To
  empty a field, send `null`. Check clients that send `null` for whatever was not
  filled in: they empty those fields, as before. If nothing remains to be changed,
  no new version is written. No shipped action has such an optional parameter.
- **`RegisterPatient` records only what the patient said about consent.** With
  `consent: true` it records a grant and with `consent: false` a refusal, which it did
  not record before. Left out, nothing is recorded; that used to count as a grant.
  Clients that relied on it must ask, and send the answer. A patient without one can
  only be seen or admitted by staff to whom the care exemption applies
  (`CONSENT_DIRECT_CARE_EXEMPTION`), or once an answer is recorded with
  `POST /api/v1/consent`.
- **An action refuses the ID of an object that does not exist,** as it
  refuses one that the caller may not use, with `AUTHORIZATION_DENIED`; in development mode with
  `INVALID_PARAM`. For an optional parameter it counted as left out, so admitting a
  patient to a bed that is not there admitted them without a bed. In a list of
  objects, `null` is refused too.
- **A rule that reads a list of links, such as `size(ward.patients)`, or a
  computed field is refused.** It was given the first linked object instead of
  the list, so the size was that object's number of fields, and computed fields
  are not filled in yet. No shipped pack does this.
- **An action refuses parameters of the wrong type, and names it does not have**,
  with `INVALID_PARAM`. REST passed on whatever JSON it was sent. Clients that send
  numbers or booleans as text, or extra fields, must stop. GraphQL already
  refused most of these. If a manifest of yours reads `params.x`, its action type
  must declare `x`. `RegisterPatient` now declares `family` and `given`, which it
  read without declaring them.
- **Packs have a stricter format, and packs for v0.4 do not load as they are.** What
  used to be ignored, skipped or only logged now stops the gateway from starting,
  before it has written anything, with a list of every problem and its file and
  line. `odl validate` gives the same list. `odl migrate` moves a pack over, and lists what
  only you can settle; see `docs/migrating-packs.md`. By hand:
  - In `pack.yaml`, add `format: 1`, rename `seed` to `seeds`, list
    `field-permissions.yaml` under `fieldPermissions`, and remove `provides` and
    `connectors`. The gateway wrote connectors into its log and did nothing else with
    them; `GET /admin/packs` no longer counts them.
    `version` and `namespace` are now required, and a dependency is written
    `">=1.2.3"`.
  - Remove `extend schema @namespace(...)` from the ODL files.
  - Give every link type its `cardinality`, and every type one of `@objectType`,
    `@linkType` and `@actionType`.
  - Remove what has no effect: `undo` and `retryDelay` in manifests, and in ODL
    `@deprecated`, `@terminology`, `@function`, interfaces, `scalar` lines, `weight`
    and `analyzer` of `@searchable`, `cache` and `ttl` of `@computed`, and directives
    where they did nothing, such as `@constraint` on a parameter of an action.
  - Give a field with `@link` a list type if there can be several, and no `!`
    if there is one: the API never promised it.
  - Replace stored lists. PostgreSQL never kept them: `[String]` came back as text,
    and `[Int]` was refused. Use `String` to keep the text that is stored now, `JSON`
    in a new field for a list of values, and a link type for objects.
  - Make a field that gives the links themselves a list, such as `[AdmittedTo!]`.
  - In field permissions, rename `fieldsByRelation` to `fieldsByRole`, which it
    always was, and take out `id`. Name every stored field of a type that is listed:
    under roles, under `alwaysVisible`, or under the new `hidden`. One that was not
    named was hidden from everybody.
  - Write keys that YAML does not read as text in quotes, such as a role `"01"`, and
    each key by itself: `[a, b]: ...` was one key with that name.
  - Give every type with a `@sensitive` field field permissions, and do not list the
    field under `alwaysVisible`. `@sensitive` had no effect before.

  Also refused: keys, directives and arguments that are not known; a primary field
  that is not `id: ID!`; a `@link` field whose type is not what the link leads to; YAML aliases and tags; a
  file that is missing, or not listed in `pack.yaml`; a type, action or pack defined
  twice; a dependency that is not loaded or too old; a pack named in `DOMAIN_PACKS`
  that is not there; and permissions, field permissions or seeds for types or fields
  that do not exist. A pack that uses the types of another must depend on it, and
  only the pack that defines a type may give it permissions.
- **Some names are refused in packs:** names that are not in `PascalCase` or
  `camelCase`, names of the platform such as `User` or `ObjectSet`, names that end like
  generated types (`Filter`, `Connection`, `Input` and others), and two names that
  become one in the API or the database, such as `Bed` and `Beds`, or `LabTest` and
  `Labtest`. So are names that every JavaScript object has, such as `constructor`. The
  plural of an object type must differ from every object type, itself included; where
  the rules of English give a wrong one, declare it with `@objectType(plural: ...)`.
- **Actions can only set fields that the type has.** The name of a column, such as
  `review_status`, used to set `reviewStatus` past all its checks. A link without a
  required field is refused before anything is written; PostgreSQL refused it already.
- **A `JSON` field does not take a bare text.** PostgreSQL read it as JSON, so `"5"`
  became the number 5, and `"abc"` was refused. Send the object or list itself, not
  its text.
- **`deleteLink` fails if an end of its filter leads nowhere,** such as an optional
  parameter that was left out. That end was ignored, so with `expect: ALL` the links
  of every other object went too. No shipped pack has such a filter.
- **The AML and supply chain packs hide their `@sensitive` fields.** They had no field
  permissions, so whoever could see an object saw all of it. Now `name`, `dateOfBirth`
  and `taxId` of a customer and `accountNumber` of an account need one of the roles
  `compliance_analyst`, `compliance_officer` and `bsa_officer`, and `contactEmail` of a
  supplier needs `procurement_manager` or `supply_chain_admin`. The login has to give
  these roles, with these names; relations in OpenFGA do not count. Users without them
  get `null`, and are refused if they filter, sort or group by such a field.
- **Clinicians and nurses in charge see `presentingComplaint` of a patient.** The
  field permissions did not name it, so nobody did.
- **`@readonly` has an effect:** an action that sets such a field is refused. Seeds
  can set it. No shipped pack uses it on a type.
- **The core pack has no types any more.** Its interfaces never appeared in the API,
  and its scalars need no declaration. Packs still depend on `openfoundry.core`.
- **The CEL evaluator service is gone.** The gateway evaluates rules itself. Remove
  the `cel-evaluator` container, and `CEL_EVALUATOR_URL`, `CEL_PORT` and, in the
  chart, `celEvaluator` and `celEvaluatorService` from your settings; they do
  nothing. The `cel-evaluator` image is no longer published. Building from source
  needs Go 1.21 or later.
- **Rules are checked against the types when a pack loads.** `patient.status != 'ACTVE'`
  was true for every patient, so a typing error switched a precondition off. The gateway
  now refuses a rule that names a field or enum value that does not exist, or compares
  what can never be equal. In your own packs:
  - Write a parameter that is no object as `params.reason`, not `reason`.
  - A field that refers to an object is that object in rules, as a link is. Write
    `shipment.order.id == order.id`; `shipment.order == order.id` was the way before.
    Only its `id` can be read. Objects themselves cannot be compared.
  - Write `timestamp()` or `duration()` around both sides to compare times and
    durations. As texts, 10:00+01:00 came after 09:30Z, and `PT60M` was not `PT1H`.
  - Write `double()` around a whole number to add it to a `Float` or multiply it. Such a
    rule always failed.
  - `duration()` reads ISO 8601 only: `PT2H30M`, not `2h30m`.
  - No parameter can be called `actor`, `now` or `params`.
- **What an action does is checked when a pack loads.** A wrong name in a manifest was
  stored as text, or as nothing, once somebody ran the action. Now every path, type and
  required field is checked. In your own manifests:
  - Write texts in quotes of their own: `status: "'CLOSED'"`. `status: "CLOSED"` is now
    a name, and refused. Before, a name with a typing error was stored as text.
  - Write `patient.id` where a text or an event is given an object. A field that refers
    to an object takes the object itself, `patient`.
  - Give every event and webhook an `object: "patient"`, which it is about, and every
    webhook a `body`. Without one, all that the action had read was sent.
  - Name environment variables in the `url` and `headers` of webhooks so that they
    contain `WEBHOOK`. Others are refused, so that a pack cannot send away a password.
  - Give `recordConsent` a `purpose` and a `decision`. Left out, they counted as direct
    care and as a grant. Its `subject` must be somebody that the action creates; for
    everybody else, there is `POST /api/v1/consent`.
  - Give a field a value of its type, a new object all its required fields, and a link
    ends of the right types. `deleteLink` needs at least one end in its `filter`, and
    ends are parameters or created objects, not paths.
  - Create one object of each type in an action, and none with the name of a parameter.
  - Remove `version`, `reversible`, `rollback`, `retries`, `method`, and `active` of a
    `filter`.
- **Packs say who may run each action, and who may see each type.** The gateway used to
  guess: it made up the name of the permission from the name of the action, asked for it
  on the first object, and for `viewer` on the others. Adding a type could rename a
  permission. To move your own packs over:
  - Write on every object what the caller needs: `book: Book! @param(permission:
    "can_borrow")`. For the same behaviour, take what `@actionType(permission: ...)` said,
    or the old name, for the first object, and `viewer` for the rest.
    `@actionType(permission: ...)` is refused.
  - Give an action without a required object the roles that may run it:
    `@actionType(roles: ["receptionist"])`. Other actions can have them too.
  - Write a list of objects as `[Ward!]`. If it is required, it must hold at least one.
  - Write permission rules for every object type, with at least `viewer`. The gateway
    used to make up rules for a type without any.
- **Packs say which field stands behind a relation between objects.** A rule such as
  `viewer from admitted_to` worked only if a link type had the same name, `AdmittedTo`, and
  nothing warned if none had. Now write `@relation(name: "admitted_to")` on the field that leads
  to the other object, a link or an ID. Names need not match. A relation without a field
  is refused.
  - In the supply chain pack, the fields that hold IDs stand behind the three relations, and give
    access. Links of the types `OrderedFrom` and `ShipsTo` no longer do. No shipped action makes such links.
  - The AML pack loses the relations `owner` and `source_account`, which no permission used.
- **Packs say whose consent counts, and for what.** The deployment said it, and where it said
  nothing the gateway asked for the consent of a type called `Patient` to `DIRECT_CARE`.
  - Name the types under `dataSubjects` in `pack.yaml`, each with its `purpose`, or write
    `dataSubjects: {}` for nobody. A pack with a schema needs it. The NHS pack names
    `Patient`; the others name nobody.
  - Write `exemption` there for the permission that makes a recorded decision unnecessary.
    It was always `viewer`. `CONSENT_DIRECT_CARE_EXEMPTION` still decides whether it is in
    force, and still allows one type only.
  - Keep the names of purposes as they are, since recorded consent is found by them.
  - List under `consentPurposes` what else consent can be recorded for.
  - Give a link type with such a person at one end `aboutSubject: NONE`, `OPTIONAL` or
    `REQUIRED`: whether the object at the other end is a record about them.
  - Remove `CONSENT_SUBJECT_TYPES`, `CONSENT_PURPOSES`, `DEFAULT_CONSENT_PURPOSE` and
    `CONSENT_EXEMPTION_PURPOSE`, and their chart values. The gateway does not start if one
    of them disagrees with the packs, so that no check is lost without a word.
  - `recordConsent` in a manifest needs somebody whose consent counts, and a purpose that
    the packs name.
- **An effect says what the caller needs on an object that nobody gave to the action.** Write
  `permission` on an `updateObject` whose `target` is a path, such as `patient.currentBed`,
  and on a `deleteLink` that names one end only. `permission: none` is what applied until
  now. The shipped packs say `none` where they do this.
- **An action asks for the consent of everybody whom it reaches,** not only of those whom its
  parameters name: at the end of a path or on the way, in rules, values, events and
  targets, and at the other end of links that it deletes.
- **What a path leads to is settled before the first effect.** A link that an effect makes is
  not followed by a later one. If a `deleteLink` finds a link that was made since the
  action asked for permission and consent, the action fails.
- **A list of objects holds at most 1,000.** A longer one is refused with `INVALID_PARAM`.
- **The consent API refuses a request if no pack names anybody,** and needs `subjectType` if
  packs name several types.
- **Every seeded object needs a `ref`,** and everything that refers to one names it. Links took IDs
  too, and a `ref` was looked for in all packs. Now an object of another pack is
  `library:dune`, and the pack has to be among the `dependencies`. Seeds of a pack are applied after
  those that it depends on. Values are checked when the pack loads; a wrong one was only logged.
  Two objects that refer to each other cannot be seeded.
- **The fields of a link cannot refer to objects.** A person named there was seen by no
  consent check. Use another link.
- **For code that uses the packages:** `ConsentManager` in the SPI only records decisions, and needs the type of the person, the transaction and who recorded it. `DataPurpose` has no
  built-in values. `SecurityLayer` of `@openfoundry/actions` has to answer whose consent there is, with `allowing` and `consentingByLink`, and `RelationshipWriter` is gone. `@openfoundry/security` has no
  `AuthorizationService` and no `ConsentService` any more: both are in `@openfoundry/storage-postgres`, as `PostgresAccess`.
- **`RegisterPatient` no longer sends the triage category in its event.** It did so also for a
  patient who had just refused consent. Subscribers get the ID as before; read the category
  from the API, which asks for permission and consent.
- **`DischargePatient` no longer sends the destination in its event,** as it can tell that somebody died or went to a care home, and the event is now sent about patients who refused, too. It is in the
  `DischargeRecord`.
- **`patients` of a ward names those who are withheld.** In GraphQL the list has them with their ID, `_consentRestricted: true` and null for everything else. They were left out.
- **The shipped actions check roles first,** with `@actionType(roles: ...)`. The answer to
  a user without the role is `AUTHORIZATION_DENIED`, which was `PRECONDITION_FAILED`, and is
  in the audit. The roles are the same.
- **Some shipped actions ask for another permission** than `viewer`. `SubmitReport` closes
  the case, so it needs `can_close` on it, and `AssignAlertToCase` needs `can_review`. For
  a stock record, `ReceiveShipment` needs `can_adjust`, which a `warehouse_manager` of the
  record has too. A bed that is chosen needs `editor`: the same people as before.
- **Shipped actions refuse objects that do not belong together.** `SubmitReport` closed any
  case that the caller named with the report. `AdmitPatient` and `TransferWard` took a bed
  in another ward, and now also refuse one in no ward. `ReceiveShipment` marked any order as
  delivered and wrote to any stock record. In all of them the caller needed `viewer` on
  what was changed.
- **No permission rule can be called `none`.**
- **`odl generate openfga` is gone,** with the rules that it made up.
- **A manifest has to say which restricted fields it gives away.** An action could send a
  field that not everybody may see, or copy it to where others see it, and nobody who
  installed the pack was told. List the paths under `discloses` of the effect, event or
  webhook; a missing one is refused. Of the shipped packs, `FreezeAccount` sends the
  number of the account to the core banking system.
- **Two packs cannot use the same `WEBHOOK` setting,** and events of a pack cannot have a
  type that begins with `openfoundry.`, in small or capital letters. Subscribers took
  such an event for a change of an object.
- **An event or webhook that cannot be sent no longer undoes the action.** With
  `ROLLBACK_ALL`, a second transaction tried to put everything back, after others had
  seen the change. The failure is logged. No shipped pack used it but the library
  example.
- **Webhooks of the shipped packs now work, so check where they go.** `FreezeAccount`,
  `SubmitReport` and `ReceiveShipment` sent the text of the manifest, such as
  `"sar.sarNumber"`, to an address that was never filled in. They now send the values
  to `COREBANKING_WEBHOOK_URL`, `REGULATORY_WEBHOOK_URL` and `INVENTORY_WEBHOOK_URL`.
  Without the variable nothing is sent, and the log says so. `deploy/README.md` says
  how to set them. Every webhook is tried
  three times; `SubmitReport` asked for five.
- **`ToolDescriptor` has no `reversible` any more.** GraphQL always gave `false`.
- **The gateway does not start with a rule that cannot work.** It lists every rule
  with a syntax error, an unknown variable or function, or a result that is not
  true or false. `has_link`, `count_links`, `actor.hasPermission` and
  `validateJsonSchema` are refused in the same way, since they never had an
  answer, and so are names with a dot in front and Protobuf messages.
- **A manifest is refused if part of an effect would be ignored:** a `condition`
  that is not a text, or on `createObject`; and in
  `recordConsent` a `decision` other than `GRANT` or `DENY`, or a `purpose` that is
  not a text. `evidence` that turns out not to be a text fails the action.
- **Whole numbers are whole numbers in rules.** A field or parameter declared
  `Int` was a decimal number to a rule. Now `5 / 2` is 2 for such fields, and
  arithmetic with a `Float` needs `double(x)`. Comparing the two kinds works. The
  rules of the shipped packs decide as before.
- **Every `@constraint` applies to every write.** For seeds, constraints that are
  more than a simple comparison were not checked, and for links in seeds none was.
  A seed that breaks one is not written, with a warning in the log. `size` of a
  text now always counts characters.
- **Development mode evaluates rules** instead of accepting them all.

### Added

- **The audit has who read what.** Each read of something about a person whose consent counts is recorded before the answer goes out, over GraphQL, REST, FHIR, CDM and subscriptions: which objects in which version, whom they are
  about, the names of the fields, and what let the reader in (consent, the exemption, or which emergency access). No values, filters or search texts. A type can say so itself with `@objectType(auditReads: true)`, as all of the AML
  pack do. The column `objects` is new.
  The record of an action has there what it used, with the same grounds, or that nobody was asked because of `despiteRefusal`. Actions that a precondition refuses are recorded. See [Reading the Audit](deploy/README.md#reading-the-audit).
- **Emergency access to somebody who refused.** `openEmergencyAccess` in GraphQL, or `POST /api/v1/emergency-access`, with a reason: for an hour the refusal of one person does not count for the user who opened it.
  They need the permission that the pack names with `emergencyAccess` under `dataSubjects`; in the NHS pack it is `editor`, which whoever is assigned to the ward has. It gives no permission by itself, and is in the audit.
  `endEmergencyAccess` or `DELETE /api/v1/emergency-access/{id}` ends it earlier. The names are taken: no pack can have a type `EmergencyAccess`.
- **A pack can say where a refusal of consent does not stand in the way.** With `@param(despiteRefusal: true)` an action goes on for somebody who refused, as discharge and transfer do in the NHS pack: a ward
  could not discharge them. With `@link(showWithheld: true)` a list says that somebody is withheld.
- **A recorded decision about consent says who recorded it,** and the type of the person: columns `recorded_by` and `subject_type` of `consent.consent_records`. They are empty in older records.
- **The database says what wrote each version of an object,** in the column `_written_by` of its table and its history: the ID of the action, or the seed. A link has no history
  and names what changed it last. What v0.4 wrote stays without. Stop the gateways of v0.4 before the first start of this release: they do not know the column.
- **The type `Decimal`,** for numbers that must be exact, with up to 29 digits before the point and 9 after it. It is exact in storage, filters, sorting,
  `sum`, `min`, `max` and rules, which compare it with numbers and with `decimal('10.50')`.
- **A pack can change its types.** The gateway makes the tables what the pack says when it starts, if no data gets lost, and otherwise
  changes nothing and says what is in the way. Until now any new field or type kept it from starting for good. See "Changing a Pack" in
  `docs/external-domain-packs.md`. `odl diff` tells you beforehand.
- **Indexes at references and live links.** The first start adds one for each field that refers to an object and for the ends of each type of link, if it has none. It took two
  seconds for a million objects. A filter on a reference no longer reads the whole table.
- **Any PostgreSQL 17 will do, with an ordinary role.** The extension Apache AGE is not needed any more, and neither is a
  superuser. A database that began with v0.4 keeps the graph as it is; see "Database prerequisites" in `deploy/README.md`
  before you remove anything.
- **Roles and tenant can come from other claims of the login:** `OIDC_ROLES_CLAIM` and `OIDC_TENANT_CLAIM`, also nested, such as
  `realm_access.roles` of Keycloak.
- **Limits and the database pool can be set:** `RATE_LIMIT_USER`, `RATE_LIMIT_ADDRESS`, `RATE_LIMIT_TENANT` and
  `POSTGRES_POOL_SIZE`, in the chart `rateLimit` and `storage.postgres.poolSize`. See "Limits and connections" in `deploy/README.md`.
- **`odl migrate`** moves a pack for v0.4 over to the new format. It writes what is the same as
  before, and lists the rest in `pack.yaml`. The gateway refuses the pack until the list is gone.
- **`odl validate` lists what the actions of each pack send,** and where, with the
  restricted fields marked.
- **`deleteLink` takes a `condition`,** as updates and new links do.
- **The chart takes a Secret with the settings of webhooks,** in
  `webhooks.existingSecret`.
- **Events of actions say what they are about:** `source` names the action, and
  `subject` is the ID of the object.
- **`@default(value: ...)`** gives a new object or link a constant where a field was
  left out, in actions and seeds. An explicit `null` stays. It used to lift the check of
  required fields without filling in the value, so that PostgreSQL refused the object.
- **JSON Schemas for the files of a pack**, in `packages/packs/schemas`, for editors.
  They are what the gateway itself checks with.
- **The specification says what is built.** A note under a heading marks what does
  not exist, or works differently.
- **Backup and restore for the Compose stack**: `deploy/backup.sh`,
  `deploy/restore.sh` and a guide in `deploy/README.md`, covering data,
  permissions and logins together. A restore keeps the previous database.

### Security

- **What somebody may see is decided by the query that reads it.** Lists, totals, searches and aggregates left out objects when more than 1,000 were involved, and a permission or consent that changed
  in between could count as it was before. The total and the page of a list of objects are read at one moment, so that they agree.
- **An open subscription gets events of its own tenant only, and asks for consent at each.** The ID of an object in another tenant was enough to be told of its changes. Events of the platform name their tenant in the extension attribute `tenantid`; one without it, such as
  one of v0.4 that is still waiting in Redpanda, reaches no subscriber.
- **An action asks for the consent of a person by type and ID.** Two types of people with the same ID shared one decision.
- **An open subscription keeps to consent.** The first answer was kept for as long as it was open, so it went on giving the ward, bed and
  consultant of a patient who had refused in the meantime.
- **An answer no longer shows that somebody has refused consent.** If all that a caller had permission for was withheld, counts, later pages and
  errors were not quite those of a caller for whom there is nothing, in GraphQL, REST and saved sets.
- **Links are only given out as those of the right type.** `GET /beds/{id}/links/AdmittedTo` with the ID of a patient gave that patient's admissions
  to somebody who had permission for a bed with the same ID.
- **Consent is never recorded without a decision.** `POST /api/v1/consent` and `recordConsent` took a request without
  `decision` for a `GRANT`, so that a client which meant to record a refusal and lost the field
  recorded the opposite. The database cannot tell such records from others; if a client of yours
  can leave it out, ask those people again.
- **A gateway without `NODE_ENV` is no longer open to everybody.** If you ran the image by yourself, without the Compose
  stack or the chart, look in its log for `Open Foundry API gateway [DEVELOPMENT]`. If it is there, everybody who could reach
  it could read and change what was in it: check who could, and the audit records of `dev-user`.
- **A restart no longer undoes a discharge or transfer of seeded data.** At every
  start the gateway made the links in a pack's seed data again and wrote their
  permissions. A seeded patient who had been discharged was admitted again, and
  one who had been moved became visible to the first ward again. A link that was
  removed now stays removed. A link that an earlier version made again
  looks like any other: if your packs seed links, check them. No shipped pack
  does.
- **Two seeded objects with the same name are no longer taken for one.** Where a
  type has a `@unique` field, that decides which object an earlier start made.
  Before, the second of two patients with one name was not made, and its links
  went to the first.
- **Permission rules are no longer passed over because of how they are indented.** An
  indented `type` line in a `.fga` file was ignored, and with it the rules of that
  type: the type kept the rules that the platform makes by itself. Relations
  indented by a tab were dropped too. No shipped pack is written that way.
- **Two `@unique` fields can no longer share one index.** The index of
  `Visit.doctorCode` and that of `VisitDoctor.code` had the same name, so the second
  was not made. Only the check before each write was left, which two writes at the
  same time can both pass. The gateway now refuses such packs. No shipped pack is
  affected.
- **A condition that is not a rule no longer counts as none.** With
  `condition: false`, without quotes, or an empty one, an effect was always
  applied: a `recordConsent` recorded consent. So was `decision: DENIED`, which
  recorded a grant. The gateway now refuses to load such a manifest.
- **A value of the wrong type can no longer change what a rule decides.** Rules
  treat values of different types as different, so registering a patient over
  REST with `"consent": "false"`, as text, recorded consent as given. A misspelled
  name counted as left out, with the same result.
  If clients of yours register patients over REST, check that they send `false`
  without quotes, and check the consent recorded for those patients.
- **Without the right to run an action, nobody learns whether an object exists.** Most
  shipped actions checked roles after they had read the objects, so a user without
  the role got one answer for an order that exists and another for one that does not.
- **An action whose first parameter is a list of objects checks each of them.** It asked
  once, about all IDs as if they were one, so more than one was always refused. An
  optional first object that was left out was refused too. No shipped action has either.
- **FHIR and CDM ask for the purpose that is set.** They always asked for `DIRECT_CARE` and
  for the consent of patients, whatever the settings said. For an admission they now ask
  whomever the ward is a record about too, as the list of links does.
- **Consent is asked of everybody in a list of more than 1,000 records.** Whom a record is
  about was looked up for the first 1,000. An action went on without asking the others,
  and reads left out their records. Actions now take no longer lists.
- **An action on a record whose person cannot be told is always refused.** The gateway asked
  for consent under the ID of the record, which somebody could have recorded.
- **An action looks up whose consent it needs only after the permission check.**
  Records were read first, for callers without permission too. They were not
  returned.
- **Rules no longer get an answer to a question that cannot be answered.** The
  gateway does not give rules an object's links or the caller's permissions, so
  `count_links` was always 0, and `has_link` and `actor.hasPermission` always
  false; `validateJsonSchema` accepted anything for a schema given by URI. A
  precondition such as `count_links(ward, 'AdmittedTo') < 20` therefore always
  passed. In a precondition, effect condition or constraint, each now fails the
  action. No shipped pack uses them. If yours does, that check never worked.
- **Error replies no longer carry database or network error text.** Failed
  actions, relationship changes, GraphQL consent records and subscriptions could
  return it, naming tables or internal hosts. The client now gets a general
  message, or for an action a hint that a value has the wrong format or is
  already in use. The reason is logged or audited. For a failed action, a
  database error is logged by its code, table and constraint only, as PostgreSQL
  can put submitted values in the text. The platform's own messages are
  unchanged.
- **An error about a value that is taken, or that an enum does not have, no longer
  repeats the value.** An action that copies a field could show it to a caller from
  whom that field is hidden.
- **Audit records of an action no longer contain linked objects.** The state
  before a change could include a whole object that a rule had looked at, such as
  the patient in a bed.
- **Field restrictions on admissions apply to Encounters.** A pack that restricts
  fields of `AdmittedTo` hid them in REST and GraphQL, but the CDM Encounter
  view still returned them. The shipped packs have no such restriction.

### Fixed

- **Pages of a list in GraphQL no longer shift.** If an object was added or deleted while somebody paged, others came twice or not at all. A cursor is now a place in the order, and not a number of objects to skip. If the field that
  a list is sorted by is changed meanwhile, that one object can still move. REST pages by `offset`, as before.
- **The total of a list of links is right.** Over REST it stopped at 1,000, though there were more. A GraphQL field is now looked up for all objects on a page at once, and not for each by itself. The `edges` and `node` of a page do not count for the depth of a query.
- **A link that does not store the types of its link type is left out** of every list of links, and of its total.
- **Lists are fast for somebody who sees many objects.** The first page of 78,000 visible patients in a million took 4 seconds, and takes about 10 ms. To sort those by a field still takes seconds. The first start makes an index for each type, and nothing can be written meanwhile.
- **A second gateway waits for the first one at an upgrade.** It gave up after about half a minute, which is too short if a large table gets an index.
- **A gateway lives on when PostgreSQL restarts or fails over.** It ended when the database closed a connection that was not in use, or one between two queries of a transaction. Now it opens new ones, and only
  what was under way fails.
- **Groups of an aggregate do not change places between pages.** Groups with the same value could be on two pages, and others on none.
- **A pack whose long names of types and fields run into the same name for three indexes starts.** The gateway looked for a free name without end.
- **A grant, a revocation or a decision about consent through the API is stored together with its audit record,** or not at all. If the audit failed, the change stood without a record, and the caller got
  an error.
- **To take access away through the API waits for the grants and decisions that it is storing in the tenant.** It could be confirmed first, and the access came after it.
- **FHIR searches find patients in development mode.** They found nobody.
- **FHIR and CDM lists no longer leave out patients because others refuse.** They took the first 100, or 1,000 for an export, and then removed those who
  refuse, so a search gave fewer than there are. `truncated` and `X-CDM-Export-Truncated` now speak only of what the caller may see.
- **Seeds are made once.** One that was deleted or renamed was made again at the next start, and one without a unique value, name or title at every start. The database now remembers
  each by pack and `ref`, for each tenant. Two gateways that start together no longer make one twice. For what v0.4 made, see "Seed Data" in `docs/external-domain-packs.md`.
- **Two gateways no longer choose the same ID.** IDs were a time and a counter that began at 1 in every process, and the chart runs two gateways:
  under load, new objects and links were refused as duplicates (640 of 9,000 in a test), and two events could have one ID. New objects, links, actions, audit records
  and events have UUIDv7 IDs now. Those that exist stay as they are. To a client an ID is a text without meaning.
- **A sort or an aggregate by a field that does not exist** gives `VALIDATION_ERROR` everywhere. In storage it was a database error, which is
  retryable.
- **Saved sets no longer depend on the graph.** In the Compose stack their table was in the same schema as the graph of Apache AGE, and
  would have gone with it. The first start moves it to `public`.
- **Kubernetes leaves a gateway the time to start.** It was restarted after about 45 seconds.
- **Writes no longer slow down as the database grows.** Every write also went to a copy of all objects as a graph, which
  nothing read, and which was searched from end to end each time. With 100,000
  objects of a type an update took 22 ms on our test machine, and takes 4 now.
- **Changed settings of the chart reach the gateways.** `helm upgrade` changed the ConfigMap, and gateways that were
  running kept the old values until something else restarted them.
- **With Redis, requests that are refused to one user no longer count for the tenant.** One client that went on
  asking could use up the limit of all.
- **Health probes are not refused for too many requests.** They counted for the address that they came from.
- **A value of the wrong form in the filter of a REST list is a 400, not a 500 that asks to be tried again,** such as
  `filter[beds]=abc` or a date that is none.
- **An action no longer fails because telling others about it did.** If the handler of a side effect threw an error, the caller got
  a 500 although everything was written.
- **If rules cannot be evaluated for a moment, the caller is told so,** and not that the data or the parameters are wrong.
- **No part of a filter is passed over.** With PostgreSQL an unknown operator, a condition without one, or an `or` beside an `and` was
  dropped, and the rest found more than was asked for, up to every object that the caller may see. In GraphQL the same
  happened to `{ eq: $id }` if the variable was null or left out. (Beside another operator on the same field, one
  whose variable is left out is still not there: that is a rule of GraphQL.) An empty `or` finds nothing now, nor does an empty `NOT`.
- **A saved set keeps to its `limit` when it is run.** It gave everything. Its aggregation counts all that match, as before.
- **`spec:all` keeps to `DOMAIN_PACKS`,** as its guide says. It wrote the API documents for all packs,
  with the CDM queries even if no pack declares `cdm`.
- **The chart takes `emptyDir: {}` as a volume for packs,** as its documentation said. It refused it.
- **Numbers in packs are kept as written.** `9007199254740993` became
  `9007199254740992`. A number that cannot be kept is refused.
- **Rules see a `Date` as a day,** such as `2026-01-31`, and a `Duration` as `PT2H`. With
  PostgreSQL they were given a time and an object, so `patient.dateOfBirth ==
  '1990-01-31'` never held. No shipped rule reads one.
- **`evidence` in `recordConsent` is a value like any other.** Its quotes were stored
  with it: `'Recorded at registration'`.
- **Events of an action can name the ID of an object that it created.** `patient.id` was
  empty in the event that `RegisterPatient` sends.
- **`_redactedFields` no longer names fields that follow links,** such as `currentWard`.
  They were listed as withheld for every type with field permissions, though GraphQL
  gives what they lead to. REST, which does not, sent `"currentWard": null` even for a
  patient who is admitted; now it leaves such fields out, as its OpenAPI document says.
- **A type may have only an ID,** or an ID and links. Its tables could not be made.
- **Objects with a `Duration` can be updated.** Copying the old state to the history
  failed, and the update with it.
- **Links keep lists in `JSON` fields.** An empty list became `{}`, and others were
  refused.
- **An action keeps a `JSON` value whole.** One with the keys `_id` and `_type` was
  taken for an object of the platform, and only its `_id` was stored. In a manifest
  that uses a `JSON` parameter as the target of an effect, the caller could name any
  object that way. No shipped pack does.
- **A restart no longer records a new schema version.** PostgreSQL returns the recorded
  schema with its keys in another order, which counted as a change, so every start
  added a version equal to the last. The extra versions do no harm.
- **A FHIR Encounter starts when the patient was admitted.** `period.start` was the
  time the admission was recorded, which differs if it was entered later or
  imported.
- **Refused links and missing objects have error codes** in the storage providers:
  `REFERENTIAL_INTEGRITY`, `CARDINALITY_VIOLATION`, `OBJECT_NOT_FOUND` and
  `LINK_NOT_FOUND`, instead of plain errors.
- **A field restriction on a link type is no longer reported as unknown** when
  the pack loads. It was applied all the same.
- **A CDM export says when it was cut short.** Storage returns at most 1,000 rows
  for one query, but the export assumed 10,000. A larger export stopped at 1,000
  rows with `X-CDM-Export-Truncated: false`. The header is now correct, and
  `X-CDM-Export-Limit` gives the real limit.

## [0.4.5] - 2026-12-27

Replaces 0.4.4, which was withdrawn the day it was released: it could stall under
ten simultaneous actions (see **Fixed**). Upgrading from 0.4.3 or earlier, read
the breaking changes of both.

### Security

- **Consent now covers every way to read about a data subject.** Reading a
  patient who refuses consent was blocked, but not:
  - aggregates: grouping by `name` and `nhsNumber` returned both for them;
  - links: `GET /patients/:id/links/AdmittedTo`, the GraphQL `admissions` field
    and other link fields gave their admission dates, reasons and ward;
  - the CDM projection of records about them, such as `DischargeRecord`.

  The caller needed `viewer` on the object at one end. A subject who refuses is
  now left out of all three, and of GraphQL link lists such as `Ward.patients`.
- **Actions check the consent of every data subject involved.** Only the first
  subject parameter was checked, not a second one, a list, or a record about a
  subject. No shipped pack has an action this affects.
- **Access can be granted only on objects in the caller's tenant.** The
  relationships API did not check, and OpenFGA tuples carry no tenant, so a
  granter in one tenant could grant or revoke access to an object in another if
  they knew its ID. That now fails with `OBJECT_NOT_FOUND` (404).
- **The WebSocket endpoint enforces the same limits as HTTP.** Queries and
  mutations sent over it skipped the rate limit, the depth, breadth and cost
  limits, and the production ban on introspection. Operations over a WebSocket,
  subscriptions included, now count towards the caller's rate limit.

### Fixed

- **Actions no longer stall the gateway when several run at once.** An action
  held one database connection for its transaction and asked the pool (10
  connections) for a second, to check `@unique` fields (new in 0.4.4) or to find
  the links it deletes (since before 0.4.3). Ten at once left none free: every
  request, health checks included, waited out the 5-second timeout and most of
  the actions failed. Reads inside an action now use its own connection, and so
  see what the action has already written.
- **A consent record made by an action commits or rolls back with it.**
  `recordConsent` wrote through a second connection, so the record survived an
  action that then failed.

### Documentation

- **The README no longer says that redaction hides link fields.** It never did:
  see "Production and security posture" for what protects them.

### Breaking changes

- **Custom storage providers need three more methods.** `Transaction` in
  `@openfoundry/spi` gained `getObject`, `queryObjects` and `getLinks`. The
  conformance suite covers them.
- **Aggregates over more than 1,000 data subjects, or records about them, are
  refused** (corrected: this entry first said 10,000) with `AGGREGATE_TOO_LARGE`. Narrow the filter. Other types have no
  limit.
- **Create an object before granting access to it.** The relationships API used
  to accept any ID.

## [0.4.4] - 2026-12-27 [WITHDRAWN]

Use 0.4.5, which contains everything below.

### Security

- **An action now checks every object passed to it, not only the first.** An
  action's permission (`can_<verb>`) is defined on its first object parameter,
  and the others were never checked. A caller allowed to submit one report
  could name any case as `SubmitReport`'s second parameter and close it. The
  caller must now also be a `viewer` of every other object given. This can
  refuse calls that used to work: see **Breaking changes**.
- **An object parameter must be an ID.** A caller could send a made-up object
  instead (`{"_type": "Account", "_id": "..."}`), and the action used it as it
  was: its fields decided what the preconditions saw, and its type and ID
  decided which stored object was written. Anything but an ID, or a list of IDs
  for a list parameter, now fails with `INVALID_PARAM`.

### Fixed

- **Actions validate what they write.** Validation (types, required fields,
  enums, `@constraint`, `@immutable`, `@unique`) ran only in the engine's object
  manager, which actions bypass, so `OpenCase` stored `priority: "BANANA"` and
  `FileReport` stored a negative amount in a field declared `value > 0`. Every
  create, update and link effect is now validated inside the transaction, and a
  failure rolls the action back with `VALIDATION_ERROR` and the field's path.
  Constraints too complex for the engine are evaluated by the CEL service. An
  update checks only the fields it sets, so an old invalid value elsewhere on
  the object does not block it. A constraint that cannot be evaluated is logged
  and not enforced, as before.
- **Consent applies only to data subjects.** It was checked on every object as
  if each were a patient. With the direct-care exemption off (the Helm default)
  every list was empty and single reads returned only the ID; with it on, a
  nurse who could view a ward was refused it, because the check was made against
  `patient:<ward id>`. Consent now covers the types in `CONSENT_SUBJECT_TYPES`
  (default `Patient`) and records with a field that refers to one, such as
  `DischargeRecord.patient`, where the patient's consent decides. Version
  history over REST follows the same rule for each version.

### Documentation

- **The README no longer promises what does not work yet.** No service runs the
  sync connectors, and the generated SDK's client calls are not implemented;
  both moved to the roadmap. It also says that audit records are written after
  the action commits, and no longer calls them append-only, which the database
  does not enforce.

### Breaking changes

- **Grant `viewer` on the objects your actions refer to.** In the NHS pack,
  `AdmitPatient` needs it on the ward, the consultant and the bed, and
  `TransferWard` on the destination ward and bed. Staff who move patients to
  wards they are not assigned to need a grant there. A refusal names the
  parameter. `deploy/README.md` has the table.
- **Actions that store invalid values now fail.** Check manifests that write
  enum, constrained or `@unique` fields before upgrading.
- **Set `CONSENT_SUBJECT_TYPES` if your data subjects are not `Patient`.** Types
  it does not cover are now readable on authorization alone. The gateway logs
  the covered types at boot, and refuses to start if a configured type is not
  declared by a loaded pack.

## [0.4.3] - 2026-12-27

### Security

- **axios 1.23.0** (#100). The scheduled scan found axios 1.20.0
  (CVE-2026-139876, HIGH, fixed in 1.21.0) in the five Node images, and
  Dependabot reported CVE-2026-144616 (medium, fixed in 1.22.0). axios comes
  in only through the OpenFGA SDK. The HIGH is not reachable here: it needs
  axios's fetch adapter and a caller-supplied abort signal, and the SDK uses
  the default HTTP adapter and passes no signal. The version was held back by
  this repository's own `axios` override, which is now `^1.22.0`.
- **Service images upgrade every Alpine package at build time** (#96). The
  five Node service images (api-gateway, ontology-engine, action-executor,
  security-service, sync-engine) upgraded only `libcrypto3` and `libssl3`
  over `node:24-alpine`, so every other OS package stayed at the base
  image's version. The daily scan found busybox 1.38.0-r9 (CVE-2026-124747,
  a heap overflow in `wget`'s FTP resume; fixed in r12). The flaw is not
  reachable as shipped: the only `wget` the platform runs is the compose
  healthcheck's plain-HTTP `--spider` request to `localhost` (the Helm
  chart uses `httpGet` probes), never FTP or resume. The runtime stages
  now run a full `apk upgrade`, as the CEL evaluator already did, which
  installs busybox 1.38.0-r13 and will pick up later Alpine fixes on the
  next fresh build without a per-CVE edit. CI and release builds are always
  fresh; a local `docker compose build` reuses the cached layer, so rebuild
  with `--pull --no-cache` to pick up a new fix. Node (not an apk package)
  is unchanged.
- **Releases scan the images they push.** The release workflow checked that
  CI had passed on the tagged commit, then built the images again and
  pushed them without scanning them, so a published image was never the
  one CI scanned and an advisory that appeared after CI could ship. It now
  scans all six images with the same Trivy version and HIGH/CRITICAL gate
  as CI after building, and pushes nothing if any finding remains.

## [0.4.2] - 2026-12-17

### Security

- **CEL evaluator image: Go 1.27.5 and golang.org/x/net 0.64.0.** The
  scheduled image scan (#92) flagged the evaluator and its health probe for
  CVE-2026-97044 and CVE-2026-97047 (Go standard library and x/net) and
  CVE-2026-97048, CVE-2026-97049 and CVE-2026-97053 (standard library). The
  builder moves to Go 1.27.5 and x/net to 0.64.0 (with x/text 0.44.0 and
  x/sys 0.50.0, which it requires), in go.mod and in the probe's build
  module. The affected packages are linked through grpc-go, not used by the
  evaluator's own code, and no path to them was found reachable as
  deployed (gRPC-only plaintext server with no outbound connections; the
  probe dials the local server): this is scanner remediation and defence
  in depth.

### Changed

- **CEL evaluator runtime base: alpine 3.25** (was 3.24), taken from
  Dependabot #89. The image still runs `apk upgrade` at build time, scans
  clean and runs as the same unprivileged `cel` user.
- **Dependency updates** (Dependabot #91, #90, #87): graphql-ws 6.5.0,
  ioredis 6.2.0, ws 8.23.3 (the root `ws` override floor moves with it),
  jose 6.3.1, turbo 2.11.16, @types/node 24.19.5, and the OpenTelemetry
  SDK as one train: `sdk-node` and the OTLP trace exporter 0.303.0 with
  `sdk-trace`, `sdk-metrics` and `context-async-hooks` 3.2.0. #87 offered
  0.302.0 with 3.1.2, but declared as `^3.1.2` the stable packages resolved
  to 3.2.0 while `sdk-node` 0.302.0 pins 3.1.2 exactly, leaving two copies
  of the core packages; the newer train leaves one.
- **GraphQL.js 17 and Apollo Server 6** (Dependabot #84 and #83, which
  only work together): `graphql` 17.1.0, `@graphql-tools/schema` 11,
  `@apollo/server` 6 and `@as-integrations/express5` 2. Apollo Server 5
  requires graphql 16, and Apollo Server 6 requires 17, so #84 alone left
  the server on an unsupported GraphQL. The generated schema, OpenAPI and
  AsyncAPI documents are unchanged, as are error responses (stack traces
  stay off). Custom builds that add `@cacheControl` or Apollo constructor
  options should read Apollo's 6.0 migration notes.

## [0.4.1] - 2026-11-28

### Fixed

- **Errors reach clients with the right code, and only platform errors
  carry their own.** GraphQL put the spec's envelope under
  `errors[].extensions.openfoundry` and left `extensions.code` unset, so
  Apollo Server filled in `INTERNAL_SERVER_ERROR` for every Open Foundry
  error: a `FORBIDDEN` refusal or a `VALIDATION_ERROR` looked like a server
  fault to clients and gateways that read `extensions.code`. It now mirrors
  `openfoundry.code`. Both transports also decided an error's code from any
  string `code` it carried, and its category from a fixed list of codes. A
  PostgreSQL error reached clients with its SQLSTATE (`42703`) and a Node
  error with its own code (`ERR_INVALID_URL`), while the platform's own
  structured errors lost theirs: a saved Object Set update or delete of a
  missing set was a retryable 500 instead of 404 `OBJECT_SET_NOT_FOUND`, a
  non-creator's update a 500 whose message read `[object Object]`, and
  `UNAUTHENTICATED` a 500. One classifier now serves REST and GraphQL: an
  error that is a `PlatformError` (code, category, message, retryable --
  the engine's and stores' structured errors, `SchemaGuardError`, and the new
  SPI `OpenFoundryError`) keeps its code, category, message, retryability and
  details; an `Error` with a well-known code (spec §8.8) keeps its code and
  message; anything else is `INTERNAL_ERROR` with the generic message.
  System and timeout errors never carry their own message or details, and a
  `GraphQLError` the API did not build is classified like any other error. A
  provider marks its own extension codes by throwing a `PlatformError`.
- **A failed consent write no longer returns the store's error message**
  (a connection error names hosts and ports): the client gets
  `CONSENT_WRITE_FAILED` with "Consent write failed"; the audit record keeps
  the cause.
- **A PostgreSQL search on a named field finds the field's column, and a
  field it cannot search is a 400.** Named fields went into the query as
  `fieldColName(name)`. A declared property the DDL spells differently (a
  declared `_label` is column `label`) failed with "column does not exist";
  so did a name with no column, and a non-text column (an INTEGER, a DATE,
  JSONB) failed with "operator does not exist". Each was a retryable 500.
  The provider now resolves named fields against the table's columns: a
  name first as it always has been, and only when that names no column, a
  declared property by its own column. So every name that searched still
  does, reaching the same column (`_id`, `_type`, `_tenantId`,
  `family_name`, long names cut to 63 bytes, columns the schema no longer
  declares, `char`, `"char"` and `citext` columns, domains over them), and
  searches without named fields are unchanged. A declared name whose column
  another declared property also has (`_label` beside `label`) is not
  resolved to it. A name with no column or a non-text column is
  `VALIDATION_ERROR`, naming the fields (`details.unknownFields`,
  `details.nonTextFields`). The memory provider is unchanged: it searches the
  named fields with string values and ignores the rest.
- **A search page of none counts the hits.** On PostgreSQL, `limit: 0`
  (GraphQL `first: 0`) returned `totalCount: 0, hasNextPage: false`, since
  the count rides on the returned rows; it now runs the count, as a page past
  the end already did. A negative GraphQL `first` reached storage as a
  negative LIMIT (an error on PostgreSQL, a slice from the end on memory)
  and now counts as 0.
- **A repeated REST `fields` parameter is honoured.** `?fields=a&fields=b`
  arrives as an array, which was ignored, so the default fields were
  searched; every occurrence is now read, each comma-separated as before.
  An empty `fields=` still names none, and `fields=,` still searches
  nothing.
- **A memory-provider search over a property named like an
  `Object.prototype` member** (`constructor`) failed with a TypeError while
  building highlights; it now matches and highlights it.
- **OpenAPI:** the `Pagination` component named fields no response has
  (`total`, `hasMore`); it now has the `totalCount`, `limit`, `offset`,
  `hasNextPage` and `hasPreviousPage` the list, search and link routes
  return. The search route documents `fields`, `offset`, the limit's default
  (20) and maximum (100), its hit shape and its 400 and 403 responses.
- **Release assets:** 0.4.0's `image-digests.txt` named the local compose
  images (`deploy-api-gateway@sha256:...`) instead of the published ones;
  the digests were right. The release now records
  `ghcr.io/syzygyhack/open-foundry/<image>@sha256:...` as the registry
  reports it after the push, and fails if it cannot.

## [0.4.0] - 2026-11-27

### Breaking changes

Each item is described in full under Added or Fixed; this lists what an
upgrade can notice.

API callers
- **Field restrictions are checked on query inputs.** A caller with field
  restrictions is refused (REST 403, GraphQL `FORBIDDEN`) for a hidden field
  in a list filter (and GraphQL `orderBy`), an aggregate's fields, `groupBy`,
  filter or `orderBy`, named search fields or a GraphQL search filter, a saved
  Object Set's stored filter and sort when executed, or a saved set's filter
  and its aggregation's inputs when aggregated (spec §7.1.3).
  Leading-underscore names other than the platform's system fields are no
  longer exempt.
- **Filters and sorts on a type's primary field use it.** REST `filter[id]=`,
  GraphQL `filter: {id: ...}` (lists and search), aggregate filters, saved
  sets, and GraphQL list and saved-set sorts on the primary field now reach
  storage as `_id`, so results and ordering can change (before, they named a
  property no row stores; see Fixed).
- **Search by such a caller looks in fewer fields.** With no fields named, it
  searches the caller's visible, stored, single-valued `String` properties, so
  the same request can return different hits and scores. An empty field list
  (GraphQL `fields: []`, REST `fields=,`) searches nothing; REST `fields=`
  still means no fields named.
- **Undeclared types and filter fields are errors.** Once a schema is
  applied, an object or link data operation on an undeclared type (not
  `bulkMutate`, which is not guarded) is `TYPE_NOT_FOUND` and a filter on an undeclared field `INVALID_FILTER`, on
  both providers (REST maps them to 404 and 400), where the memory provider
  returned null or an empty page and Postgres a retryable 500.

Storage (SPI) callers and provider authors
- **Links follow the soft-delete rules.** `getLinks` and traversal leave out
  soft-deleted objects and their links unless `includeDeleted` is set; a hard
  delete removes the object's links; on Postgres, a traversal step filter now
  narrows that step's targets.
- **The memory provider pages like Postgres**: `getLinks` 100 links by
  default and at most 1,000; `traverse` 100 final-step nodes by default. A
  caller that read everything in one call reads the first page.
- **The memory provider matches Postgres on records**: an unset declared
  property reads `null` (or its default) instead of being absent; a deleted
  link is kept as a record; a link ID already in use is rejected; a link of a
  declared type to a missing, soft-deleted or other tenant's object is
  rejected.
- **Link pages break creation-time ties by ID**, on both providers and for
  offset paging too, so links created in the same instant can come back in a
  different order.
- **Paging arguments are validated.** A `getLinks` limit or offset that is
  not a non-negative safe integer, a malformed cursor, or a cursor with a
  non-zero offset is `VALIDATION_ERROR`.
- **Third-party providers must page links by cursor.** An action's
  `deleteLink` effect and the FHIR and CDM Encounter history read links with
  `getLinks` cursors (`LinkPage.cursor`, `QueryOptions.after`). On a
  non-empty page that reports a next page, those readers now fail when the
  provider returns no cursor or no link not already seen, rather than read
  one page. The SPI conformance suite covers cursor continuation, deletion
  between pages and invalid arguments.
- **Aggregates are validated on both providers.** An aggregate `orderBy` must
  name a `groupBy` field or an output, and outputs may not share a name or be
  named `__proto__` (`VALIDATION_ERROR`); nulls sort last in either direction.
- **Postgres: stricter writes and changed results.** A hard delete inside a
  caller's transaction requires READ COMMITTED (`VALIDATION_ERROR`
  otherwise); `commit()` throws when the server answers `COMMIT` with
  `ROLLBACK`; a new schema version whose type names cut to the same table
  name is rejected. Null-matching filters (`eq null`, `neq`, `not`, an `in`
  list containing null) now match unset columns; a search with an empty field
  list returns no hits (it searched every text column); a point-in-time read at a version's own
  timestamp returns that version (it returned the one before).

Operators
- **Helm: `helm upgrade` needs `list` on persistentvolumeclaims** in the
  release namespace, to keep the claims the release created, or
  `postgresql.retainExistingClaims=false` once they are annotated or gone.
  While a retained claim exists, rolling back or downgrading to an earlier
  chart with `postgresql.enabled=true` fails (without touching the claim).
- **Helm: the database init job gates install and upgrade.** It now runs
  before the services and fails the release on a SQL error, where it ran
  after them and reported success regardless.
- **Telemetry goes to the collector's OTLP/HTTP port, 4318.** A custom
  collector or network policy that allowed only 4317 needs a 4318 receiver or
  egress rule.
- **Helm: the CEL evaluator URL defaults to the release's own Service.**
  `celEvaluator.url` defaulted to `grpc://cel-evaluator:50051`, a Service the
  chart never creates (it creates `<fullname>-cel-evaluator`); it is now
  empty, meaning the release's Service. An install that pointed a Service of
  that name elsewhere sets `celEvaluator.url` explicitly.
- **Helm: an emptied `image.repository` falls back to the published image
  name** (`api-gateway`, `ontology-engine`, ...) rather than a short name
  (`api`, `engine`, ...). A private registry that mirrored the short names
  sets `image.repository` per service.
- **Native CEL evaluator builds need Go 1.26+** (the image pins 1.27.4).

### Security

- **Cleared CVE-2026-78661 (HIGH) from the CEL evaluator image.**
  `golang.org/x/net` v0.60.0 -> v0.62.0, with `x/text` and `x/sys` alongside it,
  in both the service module and the health probe's tools module; the build
  toolchain moves to Go 1.27.4. The advisory is a denial of service in
  `x/net/html`, which neither binary links (they take only the HTTP/2, hpack,
  httpguts, idna and trace packages, through gRPC), so this is scanner
  remediation rather than a fix for a reachable path. It had kept the scheduled
  scan red since 7 November and failed the image-scan gate on every open PR.

- **Kept `@graphql-tools/utils` on its patched release (CVE-2026-114604, HIGH).**
  `@apollo/server` 5.5.2 caps the package below 12.0.2 — the fixed version — so
  that npm installs on Node 20 avoid a transitive dependency requiring Node
  22.15. This project requires Node 24, so the cap protects nothing here; an
  override holds the package at `^12.0.3` and the gateway image ships only that.
  Without it, the routine `@apollo/server` update would have introduced the
  vulnerability.

- **Raised the `vite` and `qs` floors past six Dependabot advisories** (one high,
  four medium, one low). Vite is test tooling only, and reaches the tree as an
  auto-installed peer of Vitest. pnpm does not re-resolve a locked peer when an
  override changes, so the stale 7.3.6 entry was removed from the lockfile and
  re-resolved; 7.3.8 is now the only version.

- **Cleared eight HIGH CVEs** reported by the scheduled image scan.

  `axios` 1.18.1 -> 1.20.0 carries seven, including a security-control bypass
  via unapplied HTTP/2 settings. It is not declared by any workspace package —
  it arrives through `@openfga/sdk`, so it is the HTTP client behind every
  authorization check, and the one of the two worth treating as reachable.

  `@grpc/grpc-js` 1.14.4 -> 1.14.5 clears CVE-2026-101916. That advisory is
  server-side only: it concerns `getAuthContext` on servers created with
  `requireClientCertificate` disabled, and upstream states that clients need
  take no action. This platform uses the library solely as the client reaching
  the CEL evaluator and defines no gRPC server, so it was not exposed. The
  upgrade keeps the dependency patched and the images scanning clean rather than
  remediating a reachable flaw.

### Added

- **Cursor paging for `getLinks`.** A `LinkPage` now carries a `cursor` (where
  the page ends), and `QueryOptions.after` continues from it, in the same
  order (creation time, then ID), on both storage providers. Unlike an
  offset, a cursor does not shift when links before it are deleted, and
  `hasNextPage` is decided by the same read as the page. A cursor is opaque
  and only valid with the provider that issued it; Postgres's keeps the
  column's microseconds, which a link's returned `_createdAt` does not. A
  cursor together with a non-zero offset, a malformed one, or a limit or offset that
  is not a non-negative safe integer is `VALIDATION_ERROR`.
  On Postgres, `hasNextPage` now comes from the page read itself (one row
  more is read) with an offset too: the count is a separate statement, and a
  link committed between the two made it stale.

### Changed

- Routine updates: `@apollo/server` 5.5.2, `@grpc/grpc-js` 1.14.7 (override floor
  moved with it), `@openfga/sdk` 0.9.8, `graphql-subscriptions` 3.1.0,
  `graphql-ws` 6.4.3, `ws` 8.23.0 (override floor moved with it), `commander`
  15.1.0, `jose` 6.2.18, `turbo` 2.11.11 (locked 2.11.13), `vitest` 5.1.0 (locked 5.1.2), `pnpm/action-setup`
  6.1.1 and `azure/setup-helm` 5.1.0.

- `ioredis` 6.1.0. Its headline feature, maintenance-notification handoffs, is on
  by default but only negotiated over RESP3; the rate limiter's client pins RESP2,
  so the handshake is never sent and the connection behaves as on 6.0.

- **OpenTelemetry moves to the 3.x SDK** (`sdk-node` and the OTLP exporter
  0.301, `api` 1.10). The previous upgrade held the family on 2.x because the
  grouped proposal moved only the experimental half of the release train. This
  takes the whole train: one API, one core and one SDK line across the tree,
  including `@openfga/sdk`'s copy of the API, which now dedupes to the same 1.10.
  Production tracing is unchanged in shape: `initTelemetry` still builds a
  `NodeSDK` with the OTLP HTTP exporter, and against a live collector it exports
  parent and child spans with the parent kept across asynchronous boundaries.

  `sdk-trace-base` is retired upstream in favour of `sdk-trace`, where
  `BasicTracerProvider` is `TracerProvider` and span processors take an options
  object. Only the tests used those packages, so `sdk-trace` and `sdk-metrics`
  are now development dependencies rather than runtime ones. Passing the exporter
  positionally, as 2.x did, still compiles under the test runner, which strips
  types, but exports nothing; typecheck is what caught it.

- **The SPI conformance suite now runs against the Postgres provider too.** It
  previously ran only against the in-memory provider, so nothing held the
  production store to the contract it documents. CI's Postgres job now runs
  every case against `PostgresStorageProvider`, each test on its own data
  schema (about 30 seconds), and both providers pass all of them. The fixtures
  now use ODL scalar names (`String`, `Int`, ...) and give every link type the
  required `id` property that ODL requires. With the lowercase names, Postgres
  had made every declared property a `TEXT` column. A divergence that cannot be
  fixed at once can be declared with
  `runConformanceSuite(name, factory, { knownFailures })`, with a reason and
  the error it is expected to fail with. It still runs, and is reported as
  skipped only if it fails with that error. Any other failure fails the run, as
  does a declared case that starts passing. Registrations without
  `knownFailures`, including third-party providers, get no exemptions. The six
  divergences first declared are fixed (see Fixed).

- **The specification describes what ships.** `docs/open-foundry-spec-v2.md`
  gains the link cursor contract, the unset-property and typed-error rules,
  PostgreSQL hard-delete isolation, and field restrictions on query inputs
  (§7.1.3). Where the spec states a target the code does not meet yet, a
  "Current implementation" note says what the code does: filter node shape
  validation, cardinality after soft delete, the `deleteLink` effect's reads
  and error code, and search (per-type only, substring matching, offset
  paging, `@searchable` as an index hint). TypeDB and Neo4j are marked
  planned; the Kubernetes quick start uses the shipped chart's values; the
  error transport mapping separates REST from FHIR; field restrictions are
  described per route. `CONTRIBUTING.md` asks
  for Go 1.26+ for native CEL builds.

### Fixed

- **Helm: pinning a service to an image digest works.** The documented
  override, `image.repository=…@sha256:<digest>`, rendered
  `…@sha256:<digest>:<tag>`, which no registry accepts. A service now takes
  `image.digest` (for example `--set apiGateway.image.digest=sha256:<digest>`,
  digests listed in each release's `image-digests.txt`), which takes
  precedence over the tag. An unset, null or empty digest uses the tag; any
  other value (the string `<nil>` included) but `sha256:` and 64 lowercase hex digits fails the render, naming the
  service's values key. A service whose
  `image.repository` is emptied now falls back to its published image name
  (`api-gateway`, `ontology-engine`, ...) instead of a short name (`api`,
  `engine`) that was never published. The install example in
  `deploy/README.md` now creates the database and source-system Secrets and
  sets the values the chart requires (it failed validation as written).

- **Helm: the gateway reaches the release's CEL evaluator.** The default
  `celEvaluator.url`, `grpc://cel-evaluator:50051`, named a Service the chart
  does not create (`<fullname>-cel-evaluator`), so a Helm install started but
  every action needing CEL evaluation failed. An empty `celEvaluator.url`
  (the new default) now resolves to the release's own Service and port.

- **`deploy/init-services.sh` runs on a fresh checkout and on macOS.** It was
  committed without its executable bit, so `./init-services.sh` failed with
  "Permission denied", and it wrote the OpenFGA store ID with GNU `sed -i`,
  which BSD `sed` rejects; it is now executable and rewrites `.env`
  portably, in place (keeping its permissions; the file holds passwords), and
  reports a failed write instead of claiming success.

- **Unknown types and filter fields are errors, the same on both providers.**
  An undeclared object or link type is now `TYPE_NOT_FOUND` (REST 404) in
  object and link data operations (`bulkMutate` is not guarded yet) and a
  filter naming an undeclared field `INVALID_FILTER` (REST 400, not retryable).
  Before, the memory provider returned null or an empty page, and Postgres
  threw a raw database error that the REST API reported as a retryable 500
  with the Postgres error code. A missing object of a declared type still
  reads as null. Where the API checks first, its answer comes first: a caller
  with field restrictions gets 403 for a field outside its visible set, and a
  caller who may see no objects of the type gets an empty 200 on a REST list,
  aggregate or search (search after validating `q`: a missing query is still
  400 `MISSING_QUERY`; saved-set execution and GraphQL lists check the fields
  before that shortcut; spec §7.1.3 gives the order per route). A filter or
  sort on a type's primary field (REST `filter[id]=...`, GraphQL
  `filter: {id: {eq: ...}}` on lists and search, aggregate filters, saved
  object sets; list sorts) now reaches storage as `_id`, so results and
  ordering can change. It named a property no row stores. A filter on it, on
  the memory provider, matched nothing with `eq` and could match everything
  with `neq`, and Postgres could fail on the missing column; with the new
  filter check it would have been rejected. A sort on it left the memory
  provider's order unsorted (every value tied) and could fail on Postgres. Field restrictions are still checked on
  the name the client sent, and now also on a saved object set's filter and
  sort when it is executed: that route checked none, so a caller could filter
  or sort through a saved set on a field hidden from them. The check also
  sees every branch of a filter node, whatever its shape, treats `_id` as the
  type's primary field, and exempts only the platform's system fields
  (`_createdAt`, `_deleted_at`, ...) rather than every name with a leading
  underscore, which let a primary field such as `_recordId` through on REST
  and GraphQL; REST also let named search fields with a leading underscore
  through, `_id` included. GraphQL refuses such a list, search or filter as
  `FORBIDDEN` (not retryable), as REST answers 403; it was a plain error,
  reported as a retryable `INTERNAL_ERROR`. A search that names no fields, by a
  caller with field restrictions, looks in the type's visible, single-valued `String` properties
  only, not the primary, `@computed` or `@link` fields or names starting with
  `_` (it could name the primary field, which is not a column); an empty field
  list (GraphQL `fields: []`, REST `fields=,`) searches nothing. An
  aggregate's `orderBy` is not renamed: it names
  output aliases and grouping keys, and a caller with field restrictions may
  now sort by an aggregate's own output (it was refused as a hidden field).
  On both providers an aggregate `orderBy` must name a `groupBy` field or an
  aggregate output, and two outputs may not share a name or be named
  `__proto__` (`VALIDATION_ERROR` otherwise); Postgres sorted by an
  alias such as `_total` or `totalCount` under a different name than it
  selected it by, failing or sorting by a table column, and returned its
  value as null. Nulls sort last in either direction on both providers
  (PostgreSQL put them first in a descending sort). Both providers accept
  system fields in
  filters spelled either way (`_deletedAt` or `_deleted_at`); names inherited
  from JavaScript objects (`constructor`, `__proto__`) are not fields.

- **Traversal and link reads follow the soft-delete rules, on both
  providers.** Postgres ignored a traversal step's `filter` entirely, and
  returned edges to targets it then dropped. Both providers traversed from a
  soft-deleted start object, and `getLinks` returned links to or from a
  soft-deleted object, which the spec (§3.3 rule 3) leaves out by default. Now
  a step filter narrows that step's targets, an edge is returned only if its
  target passed the step filter and visibility checks, and soft-deleted objects
  and their links are left out unless `includeDeleted` is set. The memory
  provider's `getLinks` now pages like Postgres (oldest first by creation time
  and ID, 100 by default, at most 1000 links), and `traverse` on both pages
  the final step's nodes (100 by default) while returning every edge it
  recorded, including edges to nodes outside the returned page. An
  action's `deleteLink` effect now reads every page of links: it read only the
  first, so on Postgres (and now on memory) a match past the first 100 links
  was missed, and `expect: ALL` left the rest. It now pages with `getLinks`
  cursors (see Added), over the view that includes soft-deleted links, and
  skips those itself (links to a soft-deleted object remain candidates, as
  before): a link deleted or created during the scan can no longer move
  another past it. The API's `getAllLinks` (FHIR and CDM Encounter history)
  pages the same way; with offsets, a history record purged between two
  reads could push the current admission out of the result.

- **Filters treat unset fields the same on both providers.** On Postgres,
  `neq` and `not` silently dropped records whose field was unset (SQL compares
  NULL as unknown), and `eq null` matched nothing; the memory provider matched
  them. Postgres now follows the memory provider: `neq 'x'` and `not(eq 'x')`
  match an unset field, `eq null` (or `eq` with the value left out) matches
  exactly the unset ones, and `in` with a `null` member matches them too
  (SQL's `IN (NULL)` matched nothing).
  On the memory provider an absent field, such as `_deletedAt` on a live
  object, now counts as null, as an unset column does on Postgres.

- **Postgres: a property added to an existing type in a later schema version
  gets its column.** Object and link tables were created with `CREATE TABLE IF
  NOT EXISTS` and never altered, so writing a property that a later version
  added to an existing type failed with "column does not exist". Every
  `applySchema` now adds the columns of declared properties that are missing,
  including for versions applied before this release: on the object and its
  history table together (matched by the names the DDL gives them, cut to
  PostgreSQL's 63 bytes), in
  one READ COMMITTED transaction under the migration lock, and before the
  version's own DDL, whose indexes may name the new columns. A start-up with
  nothing to add takes no lock. Existing current rows read the
  new property as its default, or null; existing links and historical
  snapshots read null.

- **Postgres: catalog lookups use the names the tables were created with.**
  The DDL drops a leading underscore from a type's table name (`_Ward` is
  table `ward`) and PostgreSQL cuts names to 63 bytes, but search's column
  discovery and `listIndexes` looked tables up by the uncut, unchanged name
  and found nothing. `ensureIndex` names an index whose name would exceed 63
  bytes with a hash instead of letting PostgreSQL cut it (the cut name could
  be another index's, and the index was then silently not made), and
  `dropIndex` only drops an index that is on that table and column (it could
  drop the history table's lookup index). `applySchema` refuses a schema in
  which two tables would get one stored name: two types that differ only by a
  leading underscore, or a type name so long that its table and its history
  table are cut to the same name (every write to such a type failed). A
  version applied before this check keeps starting; only new versions are
  checked. A valid, complete index an earlier release made under a cut name
  is kept rather than duplicated. A search with an empty field list (what the GraphQL API
  sends when field restrictions leave nothing searchable) searched every text
  column on Postgres, hidden ones included; it now searches none, as on the
  memory provider.

- **The memory provider returns unset properties as Postgres does.** A declared
  property that was never set now reads back as `null` (or, on objects, its
  default) instead of being absent, on create and after a schema version adds
  the property; Postgres, the production store, already did this. Memory links
  also get the `id` property Postgres fills in. A property named like a system
  field (`_tenantId`, `_id`, ...) can no longer overwrite it on create: the
  memory provider let a create in one tenant write the object into another.

- **Hard delete removes the object's links, as the spec requires.** Both
  storage providers removed the object (and its history) but left every link
  from or to it, with its properties: traversal from the deleted ID still
  worked, and a one-to-one or many-to-one link kept the surviving endpoint's
  slot. Hard delete is meant for data-retention compliance, so the leftover
  links kept exactly the data it should remove. It now removes all of the
  object's links, live and soft-deleted, in the same transaction, and rolling
  that transaction back restores them (and, on the memory provider, the
  object's version history, which rollback used to lose). On Postgres a link
  being created to the object at the same moment can no longer slip in between:
  `createLink` holds a share lock on both endpoints until it commits. That
  needs the delete to read at READ COMMITTED (the default), so a hard delete
  inside a caller's transaction at a stricter isolation level is refused with
  `VALIDATION_ERROR`; a standalone hard delete opens its own READ COMMITTED
  transaction. Creating,
  updating and soft-deleting an object on Postgres now write the row and its
  history snapshot in one transaction too, so a hard delete can no longer
  slip between them and leave a history row of the deleted object behind. A
  write that Postgres aborts as a deadlock victim (or for a serialization
  failure) in its own transaction is rerun, up to three attempts, and a
  connection whose `ROLLBACK` fails is discarded rather than pooled. The memory
  provider now also refuses links to missing, soft-deleted or other tenants'
  objects, as Postgres did; links it holds from before a schema was applied
  are found by their endpoints' IDs, for reads and for the cascade.

- **Graph-mirror writes work on databases that do not preload Apache AGE.**
  Without `shared_preload_libraries = 'age'`, the first `cypher()` call in a
  fresh session fails, so each new pooled connection lost its first mirror
  write. Each write now loads AGE first by casting to an AGE type, which needs
  no privileges (unlike `LOAD`, which a non-superuser may not run even where
  AGE is preloaded).

- **Helm: the database init job runs before the services, and fails on a SQL
  error.** It was a post-install/post-upgrade hook, so it ran after the gateway
  had started and tried to migrate a database without the AGE extension or
  graph; and `psql` exited 0 after a failed statement, so the job reported
  success. It is now a pre-install/pre-upgrade hook and runs `psql` with
  `ON_ERROR_STOP`. `deploy/README.md` gains a "Database prerequisites" section
  (external PostgreSQL with AGE, a superuser role, preload recommended).
  `postgresql.enabled` is deprecated: it only ever created a volume claim, no
  server. Claims the release created are now kept: the chart keeps rendering
  each, under its own name, with `resource-policy: keep` while it exists, even
  after the value is turned off or `fullnameOverride`/`nameOverride` changes
  the generated name (a claim is the release's when its Helm release-name and
  release-namespace annotations match and it is labelled
  `app.kubernetes.io/component: postgresql` or named `*-postgresql`, so a
  differently named release does not inherit it; the namespace-wide lookup
  runs unless `postgresql.retainExistingClaims=false`), so an upgrade from an
  earlier chart (whose claim had no such annotation) cannot delete it or its
  volume. Turning the value off and on again keeps the claim's bound fields.
  An upgrade finds claims by listing the namespace's, so the account running
  `helm upgrade` needs `list` on persistentvolumeclaims there, or sets
  `postgresql.retainExistingClaims=false` once its claims are annotated or
  gone (the claim the values ask for is still looked up by name, which
  patching it needs anyway). While the claim exists, rolling back or
  downgrading to an earlier
  chart with the value on fails (without deleting it);
  `deploy/README.md` says how claims are matched and how to drop one.

- **Point-in-time reads on Postgres return the version in force at the
  requested time.** `getObjectAtTime` compared the cutoff with the time the
  history row was written (the database clock, a few milliseconds after the
  version's own timestamp), so a read at a version's own timestamp returned the
  version before it, and any clock skew between gateway and database shifted
  every answer. It now compares the version's own `_updated_at`, as the memory
  provider does; existing history rows already carry it.

- **The Postgres provider no longer leaves pooled connections pointed at
  `ag_catalog`, or loses writes to a failed graph-mirror update.** The AGE graph
  setup DDL and the Cypher helpers ran a session-level
  `SET search_path = ag_catalog, ...`, which stayed on the pooled connection.
  When the helper was handed the pool, the `SET` and the `cypher()` call could
  also run on different connections, so the mirror write failed silently.
  Inside a transaction, a failed mirror write was worse: it aborted the
  transaction, and `COMMIT` then rolled back the caller's SQL write while
  reporting success. Changes:
  - The helpers now send `SET LOCAL` and the query as one message. Inside a
    transaction they run under a savepoint, queued per connection, and restore
    the caller's `search_path` afterwards.
  - Mirror writes load AGE into their session themselves, so they also work
    where AGE is not preloaded, as on many external databases (see below).
  - `commit()` now throws when the server answers `COMMIT` with `ROLLBACK`;
    after a failed commit, `rollback()` is a no-op, so cleanup cannot mask the
    error.
  - The migration connection resets its `search_path` before going back to the
    pool.

  The migration ledger (`_schema_migrations`) is now named in its data schema
  rather than resolved through `search_path`. On first use, in a data schema
  the old code migrated (one holding the provider's object or link tables), it
  adopts the history of the ledger the old name resolved to; any other data
  schema starts empty. With the compose and Helm
  defaults that ledger is `openfoundry._schema_migrations` (the AGE graph's
  schema, through `"$user"`), not `public`. Without the adoption, upgraded
  databases would have replayed their DDL and skipped the checksum drift check.

- **Discharged admissions no longer vanish on the in-memory store.** The memory
  storage provider hard-deleted links while the Postgres provider soft-deletes
  them. Link history therefore came back empty whenever the gateway ran without
  `POSTGRES_URL`, and in every test built on the memory provider. That covers
  FHIR and CDM Encounters for discharged admissions, GraphQL
  `@link(history: true)` fields such as `Patient.admissions`, and
  `includeDeleted` traversals.

  The memory provider now soft-deletes as Postgres does: it stamps `_deletedAt`
  and bumps the version, and rejects updating or re-deleting a deleted link. It
  also rejects a link ID that is already in use. Before, a reused ID silently
  replaced the existing record, including another tenant's link.

  The FHIR and CDM Encounter projections now read every page of a patient's
  admissions. History comes oldest first, so a full first page could leave out
  the current admission. Paging follows `getLinks` cursors and de-duplicates
  link IDs. It stops at an empty page; a non-empty page that reports a next
  page but has no cursor or no unseen link, or a scan past the page bound,
  raises an error instead of returning a partial history. Postgres pages links
  by creation time and then ID, so links created in the same instant cannot
  shift between pages. The SPI conformance suite gains the cases that would
  have caught this.

- **Traces now reach the collector.** Every deployment pointed the services at
  the collector's gRPC port (4317), while the services export with the OTLP/HTTP
  exporter. HTTP/1.1 to a gRPC listener gets an HTTP/2 frame back, so every export
  failed with a parse error. The failure was non-fatal and logged only when
  `OTEL_LOG_LEVEL` is set, so it went unnoticed, and no span ever reached
  the collector. Compose and the Helm chart now point at the OTLP/HTTP receiver
  on 4318. The chart default also lacked a URL scheme, and the network policy only
  allowed egress to 4317; both are corrected. In the compose stack, the
  integration suite now produces spans at the collector (148 in one run, against
  0 before).

- **The drift issue no longer repeats itself or outlives the drift.** The scheduled
  scan commented the same findings on the tracking issue every day and never
  closed it, so it read as permanently on fire. It now fingerprints the findings
  and comments only when they change, and closes the issue on a clean scan.

- **The scheduled scan stopped reporting drift.** It embedded raw Trivy tables
  in the issue body, and Trivy's table format prepends a report summary listing
  every scanned target, clean ones included. For a service image that is a few
  hundred rows of npm packages, so one image's table measures around 150 KB
  against GitHub's 65536-character body limit; `gh issue create` was rejected and
  three consecutive red scans filed nothing. The body is now built from the
  scan's JSON as a summarised table of findings only, with a size guard as a
  backstop. The scan kept failing correctly throughout — only the notification
  was lost.

  This was latent rather than new: any finding in a Node service image would
  have hit it. The one issue this mechanism did file successfully affected only
  the CEL evaluator, an Alpine image with a handful of scan targets and so a
  table small enough to fit.

## [0.3.0] - 2026-09-07

### Breaking changes

- Raised the supported Node.js runtime from the end-of-life Node 20 line to
  Node 24 LTS across development, CI, and service images.

### Security

- Updated the CEL service and its health probe to gRPC-Go 1.83.2 so requests
  missing both authority headers are rejected rather than accepted.

### Fixed

- Corrected the domain-pack tutorial's field-redaction guidance: virtual link
  fields are authorized during traversal rather than configured as stored fields.

### Changed

- Migrated the API gateway and Apollo middleware to Express 5, including the
  named wildcard routes required by its path matcher.
- Updated the GraphQL WebSocket and subscription libraries to their supported
  major versions, with the corresponding server import and iterator APIs.
- Followed the official Prometheus JavaScript client package rename from
  `prom-client` to `@prometheus-io/client`.
- Added Redis connection-health and fail-open metrics, throttled repeated outage
  warnings, and pinned the Compose service to Redis 7.4.11.
- Updated CEL-Go through its final non-breaking release before the upstream
  module-path migration, including evaluator safety and performance fixes.
- Updated the TypeScript compiler, Vitest runner, and ODL CLI framework to their
  supported majors, and applied current JOSE and GraphQL schema patches.
- Expanded the npm dependency queue so independent major-version reviews do not
  prevent grouped routine updates from opening.
- Generated API contracts are now tracked for review; CI rejects drift from
  their source and the release checklist regenerates them after version changes.

## [0.2.4] - 2026-09-07

### Security

- Cleared the current production dependency advisories: denial-of-service
  flaws in `qs` and `protobufjs`, and a `body-parser` flaw that could disable
  request-size enforcement when given an invalid limit.

### Changed

- Upgraded to ioredis 6 while retaining RESP2 for Redis-compatible proxies and
  preserving the rate limiter's fast, fail-open behaviour during initial
  connection, reconnects, and outages.
- Aligned the shared logger on Pino 10 and the OpenTelemetry runtime and test
  packages on one coordinated release family.
- Moved the CEL evaluator build to the patched Go 1.27 toolchain while retaining
  Go 1.25 language compatibility, and refreshed the supported Node.js tooling.
- Grouped future OpenTelemetry updates together so runtime and test packages do
  not drift across coordinated upstream releases.

### Release process

- Releases now require successful `main`-branch CI for the exact tagged commit
  and reject tags that disagree with checked-in package, chart, image,
  changelog, or install-example versions. Release packaging no longer rewrites
  source metadata after checkout, and verifies the generated API contract
  versions before publishing.
- Corrected the API contract documentation: released specs use the platform
  version and the release job relies on the exact-SHA CI gate rather than
  rerunning only a subset of tests.

## [0.2.3] - 2026-08-28

### Security

- **Cleared CVE-2026-14456** (openssl denial of service via unbounded memory,
  HIGH) from the `cel-evaluator` image. `libcrypto3`/`libssl3` moved from
  3.5.7-r0 to 3.5.8-r0. Only this image was affected — it is the one built on a
  bare alpine base, while the other services use `node:20-alpine`.

  Bumping the alpine tag would not have fixed it: the `alpine:3.24` image
  itself still ships the vulnerable packages, because the fix is a package
  update rather than an alpine release and the tag is only rebuilt periodically.
  The runtime stage now upgrades against the current package index at build time,
  so the window between an upstream fix and a base-image rebuild is closed.

  **Anyone running `cel-evaluator:0.2.2` should upgrade** — that published
  image carries the vulnerable openssl.

## [0.2.2] - 2026-08-23

### Security

- **Migrated to Apollo Server v5.** v4 is end-of-life (26 January 2026), so the
  GraphQL layer was running on an unsupported runtime. v5 removes the
  `./express4` export, replaced with `@as-integrations/express4`; Express stays
  on 4.x, which is a separate upgrade.

### Added

- Releases now publish **installable artifacts**: container images per service
  and a versioned Helm chart, both to GHCR, plus an `image-digests.txt` asset so
  deployments can pin by digest. Chart `version`/`appVersion` and the image tag
  are set from the release tag, so a chart cannot advertise a version it does
  not deploy.

### Changed

- **Releases are gated on the full CI matrix for the exact tagged commit.** The
  previous gate ran build, typecheck, unit tests and image builds, but not the
  Postgres integration, stack integration, enforcement E2E, Helm lint or image
  scan — so a tag could publish from a commit where one of those had failed.
- **Provenance is attested before a release becomes visible.** Releases are
  created as drafts, attested, then published, so a failure never leaves a
  public release advertising assurance it does not have.
- Helm chart metadata corrected: it described the platform as a "clinical data
  platform" with `clinical`/`nhs` keywords, pointed `home` at a repository that
  does not exist, and defaulted to an unpullable `openfoundry` registry with a
  floating `0.2` tag.

### Documentation

- A [tutorial](docs/first-domain-pack.md) building a complete domain pack from
  scratch, with a runnable non-healthcare example under `examples/library-pack/`
  and tests that keep it from drifting.
- README rewritten around the reader (438 → ~275 lines), leading with a runnable
  example rather than an architecture diagram.
- Corrected three claims that were false or configuration-dependent: bootstrap
  seeds bypass the action pipeline, `ObjectManager` writes no audit records, and
  `@sensitive` does not redact without a field-permissions policy.


## [0.2.1] - 2026-08-23

Patch release. The source at `v0.2.0` cannot build its container images; nothing
else about that release is affected, and its published API contract artifacts
remain valid.

### Fixed

- **`cel-evaluator` image build failed.** The health-probe tools module chains
  several `go get` calls, which left `go.sum` without an entry for
  `golang.org/x/sys/unix` (reached through gRPC internals), so `go build` failed
  and `docker compose build` could not produce the image. The build now records
  the resolved sums.

### Security

- Test-toolchain advisories cleared (vitest and its transitive `vite`, `rollup`,
  `postcss`, `nanoid`, `picomatch` dependencies). These never shipped in the
  container images, but they execute in CI.
- Both CI workflows now verify the Trivy download against its published
  checksums instead of piping an unverified tarball into `tar` as root.

### Added

- Scheduled daily security scan that files an issue when newly published CVEs
  affect unchanged dependencies, so drift no longer surfaces as a failed build on
  an unrelated change.

## [0.2.0] - 2026-08-23

The theme of this release is **making the platform genuinely domain-neutral** and
**proving governance actually enforces**. NHS-specific behaviour became opt-in,
and a production-mode enforcement test suite was added that exercises real OIDC
and OpenFGA rather than the development stubs. That suite immediately found
several production-only defects, all fixed below.

### Breaking changes

- **NHS facades are now opt-in.** The FHIR (`/fhir/*`) and FDP/CDM
  (`/api/v1/cdm/*`) surfaces, and the GraphQL `cdm*` queries, only mount when a
  loaded domain pack declares the corresponding capability in `pack.yaml`
  (`capabilities: [fhir, cdm]`). Deployments without such a pack now return 404
  on those routes.
- **Governance roles default to generic.** `RELATIONSHIP_GRANTER_ROLES` and
  `CONSENT_RECORDER_ROLES` default to `admin` instead of NHS clinical roles.
  NHS deployments set them explicitly.
- **`DataPurpose` is an open string type.** The recordable consent vocabulary is
  deployment policy via `CONSENT_PURPOSES`; the NHS preset is no longer implied.
- **Action permission relations come from one derivation.** Some `can_*`
  relation names changed (for example `TransferWard` now resolves to
  `can_transfer`). Pin ambiguous names with `@actionType(permission: "...")`.

### Added

- **Relationship grant/revoke API** (REST and GraphQL) for the direct ReBAC
  tuples the action pipeline cannot mint, gated by granter roles and audited.
- **Consent-record API** (REST and GraphQL) replacing direct writes to the
  consent store, with role gating and an audit record per write and denial.
- **Keycloak realm auto-provisioning** — the bundled realm now imports with the
  audience, `tenant_id`, and flat `roles` protocol mappers the authenticator
  requires, plus test users.
- **Configurable consent model** — `CONSENT_PURPOSES`,
  `DEFAULT_CONSENT_PURPOSE`, `CONSENT_SUBJECT_TYPES`,
  `CONSENT_DIRECT_CARE_EXEMPTION`, and `CONSENT_EXEMPTION_PURPOSE`. The
  legitimate-relationship exemption is off by default.
- **`OIDC_DEFAULT_TENANT`** — opt-in fallback tenant for IdPs that do not emit a
  `tenant_id` claim. Unset keeps the fail-closed default. (Thanks
  [@wangmingzhou1986](https://github.com/wangmingzhou1986) — [#1], [#4].)
- **Boot-time authorization model validation** — the gateway verifies the merged
  OpenFGA model declares every relation the runtime checks, and refuses to start
  in production when a type is missing `viewer`.
- **Enforcement E2E suites** — production-mode security (real OIDC + OpenFGA),
  capability gating, and consent-vocabulary validation, run in a dedicated CI job.
- **CDM additions** — first-class `Transfer` object, structured name
  decomposition (`family`/`given`), dataset export (`NDJSON`/`CSV`), and broader
  `Staff` → Practitioner coverage.
- **`SEED_TENANT`** is wired through Compose and documented; the gateway logs the
  seed tenant and warns when it is unset.

### Fixed

- **GraphQL subscriptions were non-functional over WebSocket** — the resolver
  returned a bare async iterator, payloads were keyed by topic rather than field,
  and dev-mode WebSocket auth required a token the HTTP path did not.
- **Production authorization was entirely broken** — the NHS pack's OpenFGA model
  used `self`, a reserved keyword, so no model loaded and every check failed.
- **Reads failed with `CHECK_FAILED` (500) for custom packs** — a pack's
  `permissions/*.fga` replaces the whole generated type block, silently dropping
  `viewer`. Undefined relations now deny instead of raising a retryable 500, and
  boot validation catches the gap. ([#3])
- **`ROLLBACK_ALL` left created links dangling** — compensation mis-routed
  created links to `deleteObject` instead of `deleteLink`.
- **Action permission relations could be renamed by unrelated schema changes** —
  the runtime and the model generator derived names independently.
- **Seeded data appeared to vanish** — seeds land in the isolated `system` tenant
  unless `SEED_TENANT` is set; now logged, warned, and documented. ([#2])
- Served `/api/v1/openapi.json` is stamped with the real platform version, and
  the governance REST paths are published in the spec.
- Field visibility for `nurse_in_charge`, CDM export truncation signalling, and a
  pack-agnostic audit `objectType` for non-NHS consent subjects.
- HIGH-severity CVEs cleared across all six images (`form-data`, `ws`,
  `golang.org/x/net`, `golang.org/x/text`, `google.golang.org/grpc`, Go stdlib).

### Documentation

- `deploy/README.md` corrected: a missing `OPENFGA_STORE_ID` in production fails
  fast, it does not silently install an allow-all authorizer.
- The README now states plainly that the default Compose stack disables
  governance enforcement.
- `docs/external-domain-packs.md` documents the authorization-model contract
  every pack must satisfy.
- Added `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and issue/PR
  templates.

## [0.1.0-rc.3] - 2026-06-14

Initial public prerelease: ODL compiler, storage SPI with PostgreSQL+AGE and
in-memory providers, ontology engine, action framework, security layer
(OIDC/OpenFGA/consent/audit), sync engine, GraphQL/REST/FHIR APIs, Helm chart,
and the NHS Acute, AML, and Supply Chain domain packs.

[Unreleased]: https://github.com/syzygyhack/open-foundry/compare/v0.4.5...HEAD
[0.4.5]: https://github.com/syzygyhack/open-foundry/compare/v0.4.3...v0.4.5
[0.4.4]: https://github.com/syzygyhack/open-foundry/compare/v0.4.3...6195164bdfcc947c2c642451e7d48d768c8b5ae9
[0.4.3]: https://github.com/syzygyhack/open-foundry/compare/v0.4.2...v0.4.3
[0.4.2]: https://github.com/syzygyhack/open-foundry/compare/v0.4.1...v0.4.2
[0.4.1]: https://github.com/syzygyhack/open-foundry/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/syzygyhack/open-foundry/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/syzygyhack/open-foundry/compare/v0.2.4...v0.3.0
[0.2.4]: https://github.com/syzygyhack/open-foundry/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/syzygyhack/open-foundry/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/syzygyhack/open-foundry/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/syzygyhack/open-foundry/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/syzygyhack/open-foundry/compare/v0.1.0-rc.3...v0.2.0
[0.1.0-rc.3]: https://github.com/syzygyhack/open-foundry/releases/tag/v0.1.0-rc.3
[#1]: https://github.com/syzygyhack/open-foundry/issues/1
[#2]: https://github.com/syzygyhack/open-foundry/issues/2
[#3]: https://github.com/syzygyhack/open-foundry/issues/3
[#4]: https://github.com/syzygyhack/open-foundry/pull/4
