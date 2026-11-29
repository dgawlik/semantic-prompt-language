.\vm\target\debug\spl-vm.exe run examples/tmp/security_review.splb `
  -c examples/security_review.catalog.json `
  --mount workspace=. `
  --mount output=examples/tmp `
  --trace-out examples/tmp/trace.json