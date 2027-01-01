# Moving a pack from v0.4 to v0.5

v0.5 reads packs in a new format, `format: 1`, and refuses packs for v0.4. `odl migrate`
does most of the work. What it cannot know, it asks you.

The shipped packs are moved over already. This is for packs of your own.

## 1. Run it

Work on a copy, or commit the pack first: the files are changed in place.

```bash
pnpm --filter @openfoundry/packs... build
node packages/packs/dist/cli.js migrate path/to/my-pack domain-packs/core
```

Name every pack that was loaded together with yours after it. They are read, and not
changed. It matters: v0.4 made up the names of permissions from the types of all packs.
With `--dry-run` nothing is written.

Without a checkout, use the image of the gateway:

```bash
docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/my-pack:/pack" \
  ghcr.io/syzygyhack/open-foundry/api-gateway:<version> \
  node packages/packs/dist/cli.js migrate /pack domain-packs/core
```

It keeps comments and the order of things, and writes out what YAML aliases stand for. It writes what is the same as before, and takes out what
had no effect. If it finds a key that v0.4 passed over and v0.5 would act on, it takes that
out too, and says so.

## 2. Go through the list

What only you can settle is printed, and written under `unsettled` in `pack.yaml`. The gateway
refuses a pack that still has this list. Settle each point, and then delete the list.

| It says | Think about |
|---|---|
| Whose consent counts | Name the types under `dataSubjects`, each with the purpose that your deployment used. Keep the names of purposes: recorded consent is found by them. If `CONSENT_DIRECT_CARE_EXEMPTION` is on, write `exemption: viewer` as well: without it, staff lose access to everybody who has no recorded consent. See [whose consent counts](external-domain-packs.md#whose-consent-counts) |
| `"viewer"` was asked for on ... | Whether seeing an object is enough to do this with it. In the shipped packs it was not in five places: `SubmitReport` closed any case that the caller could see |
| No permission was asked for on ... | `permission: none` is what applied. Name a permission if everybody who has to run the action has it |
| A permission that the rules do not have | Nobody could run the action. Say who should |
| Anybody who was logged in could run it | Name the roles |
| It needs `"object"` | What the event or webhook is about, for whoever receives it |
| The receiver gets the values now | Whether they may have them. Until now webhooks sent the text of the manifest |
| A relation gave nobody anything | Whether it should. `@relation` on a field makes it work, and gives access |
| v0.4 made up its permission rules | Run `odl generate openfga` of v0.4.5 to see them, and write down what you want |
| An ID was empty, and is there now | Whether it is meant, and whether whoever sees the field or event may know it |
| v0.4 passed over ... | It is taken out. Write it again only if you want it to work now |
| A text that is no name here | Whether it was a typing error. It was stored as it stands |

## 3. Check it

```bash
node packages/packs/dist/cli.js validate path/to/my-pack domain-packs/core
```

This finds what the gateway would refuse, with file and line. It can say more than the list
did: names that are not allowed, `@sensitive` fields without field permissions, rules that name
a field that does not exist. The full list of changes is in the
[changelog](../CHANGELOG.md).

## 4. What has changed for every pack

Neither command can tell whether these matter to you:

- **A rule that cannot be evaluated stops the action.** A `condition` that failed was skipped.
- **What is not there is `null` to rules,** and `has()` is false for it.
- **A rule that always failed can work now,** and let an action through: one that reads the `id` of a
  field that refers to an object, for example.
- **Whole numbers stay whole in rules:** `5 / 2` is 2. The list names the rules that divide.
- **An action asks for the consent of everybody whom it reaches,** also at the end of a link
  that it only reads.
- **A `deleteLink` whose end leads nowhere fails.** It deleted the links of every other object, too.
- **Values must be of the declared type.** REST clients that send numbers or `false` as text are refused.
- **A list of objects holds at most 1,000.**
- **A field that holds an ID gives access** if a relation stands on it, as a link does: whoever may see a supplier may see its orders, if
  the rules say so.
- **A record that a link makes one about a person needs their consent,** if `aboutSubject` says so.
- **Every `@constraint` applies to every write,** also to seeds. One that breaks a constraint is left out,
  with a warning in the log.
- **The `ref` of a seeded object is its name for good.** Never change it, and never use it for
  another object, once the pack is in use.
- **Events have a `source` and a `subject`:** the action, and the ID of the object.
- **Permission rules count however they are indented.** An indented `type` line was passed over.

## 5. The deployment

Remove `CONSENT_SUBJECT_TYPES`, `CONSENT_PURPOSES`, `DEFAULT_CONSENT_PURPOSE` and
`CONSENT_EXEMPTION_PURPOSE` from your settings, but only once `dataSubjects` in the packs says the
same. While they are set, the gateway compares them with the packs and does not start if they disagree:
start it once with them, and then remove them. `CONSENT_DIRECT_CARE_EXEMPTION` stays. A webhook that takes its address
or a header from a setting can read only those whose name contains `WEBHOOK` and consists of capital
letters, digits and `_`.

Try the pack against a copy of your data before you upgrade: run each action as somebody who
may, and as somebody who may not.
