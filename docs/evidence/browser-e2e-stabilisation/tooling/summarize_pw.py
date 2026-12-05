"""Print the result lines of a Playwright list-reporter log, with long paths shortened."""
import re
import sys

sys.stdout.reconfigure(encoding="utf-8")
for line in open(sys.argv[1], encoding="utf-8", errors="replace"):
    if re.search(r"✓|✘|  -  |\d+ (passed|failed|skipped|flaky|did not run)", line):
        short = re.sub(r".*[\\/]tests[\\/]e2e[\\/]", "", line.rstrip())
        print(short[:170])
