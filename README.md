# Git History Export Tools

Tools for exporting your contributions from GitLab and Jira.

## GitLab Export

1. Setup `.env` with your GitLab credentials
2. Extract all git activity:
   ```bash
   bun git.ts --out git_history.json --types commits,merge_requests,issues,events
   ```