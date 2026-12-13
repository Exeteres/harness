# Harness development

1. **Keep repository-only guidance here.** `assets/_AGENTS.md` is deployed
   globally.

2. **Let the model enforce access rules by default.** Express the rules in
   instructions. Add separate permission or policy restrictions only when
   explicitly requested.

3. **Keep machine-specific settings in the consuming Home Manager configuration.**
   Keep private configuration and credentials outside this repository. Accept
   runtime file paths for secrets. Never include credentials in store-backed files.

4. **Group plugin sources by feature.** Use `plugins/<name>/` with `server/`,
   `desktop/`, and `shared/` as needed.

5. **Keep the harness opinionated.** Whenever the harness is enabled, enable
   all bundled plugins and apply all harness settings. Expose a toggle or
   customization option only when the user explicitly requests it.

6. **Validate changes before handoff.** Format with Alejandra and run
   `nix flake check path:.` from the repository root.
