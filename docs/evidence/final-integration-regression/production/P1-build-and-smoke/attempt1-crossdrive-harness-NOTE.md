# Production build attempt 1 — harness artefact (not a product defect)

The first build used a production copy in the scratchpad on drive C: whose `node_modules` was a junction to
`D:\Accion-Project\integration\team4c\node_modules` (as the documented launcher does, but the launcher keeps the copy on
the same drive, `D:\Accion-Project\.work\prod`). webpack resolved the junction's real path and produced a cross-drive
relative request, so the build failed in 26 s with:

    Module not found: Error: Can't resolve './D:/Accion-Project/integration/team4c/node_modules/next/dist/client/next.js'
    Module not found: Error: Can't resolve './D:/Accion-Project/integration/team4c/node_modules/next/dist/client/app-next.js'
    > Build failed because of webpack errors

The documented launcher's last run (`.work\logs\demo-prod-20261110-210454`, read only) built successfully (exit 0, 57 s)
with a same-drive copy. Attempt 2 used `D:\t9prod\team4c` (same drive, outside the project; removed at the end of the
task) and built successfully (exit 0, 33 s). The attempt-1 log file was overwritten by attempt 2 (the folder rename did
not take effect); the error text above is copied from the console output of attempt 1.
