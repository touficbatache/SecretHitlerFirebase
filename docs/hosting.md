# Hosting

- The API runs in `europe-west1`, next to the database. Each move makes several trips to the database in a
  row, and from the United States each of them crossed the Atlantic.
- The old address in `us-central1` still runs, for apps loaded before the change. It will be removed.
- **No instance is kept warm**, on the owner's decision: it would be billed even when nobody plays. The
  first request after a quiet moment is slower. The same goes for anything else that adds a recurring
  cost.
- Merging to `master` deploys, once the tests pass: the functions first, then the database rules. New
  rules then never run with old functions, and a failed deploy leaves the rules as they were.
