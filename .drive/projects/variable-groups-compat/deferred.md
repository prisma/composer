# Deferred

- **Give each template Service only the variables it needs.** Today every template Service receives every template variable, including every database password. Service variables make it possible to narrow that. It changes what existing apps receive, so it needs its own design.
- **An app upgrading directly from a version before 0.35.0** can have one service receive another's old variable once, because node addresses changed in that release. Slice 1 adds a line to the deploy guide telling such an app to deploy once with a release from 0.35.0 to 0.39.0 first. A check that refuses the deploy instead is left for later.
- **Count everything the platform counts toward 50 before a deploy starts.** Composer counts only the variables it sets. Removals, and variables a user added to the service, also count, so the platform can still refuse a request partway through a deploy.
