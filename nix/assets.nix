{
  config,
  lib,
  ...
}: let
  # Link individual files so users can keep their own assets alongside them.
  files = dir: include: let
    sources = lib.filesystem.listFilesRecursive (../assets + "/${dir}");
    target = source: "opencode/" + lib.removePrefix "${toString ../assets}/" (toString source);
  in
    builtins.listToAttrs (map (source: lib.nameValuePair (target source) {inherit source;}) (builtins.filter include sources));
  markdown = source: lib.hasSuffix ".md" (toString source);
  review = builtins.readFile ../assets/review.md;
  indent = lines: lib.concatStringsSep "\n" (map (line: lib.optionalString (line != "") "   ${line}") lines);
  coordinator = description: policy: {
    text =
      builtins.replaceStrings ["@description@" "@workerPolicy@" "@review@"]
      [description (indent policy) (indent (lib.splitString "\n" (lib.removeSuffix "\n" review)))]
      (builtins.readFile ../assets/agents/coordinator.md.in);
  };
in {
  config = lib.mkIf config.programs.harness.enable {
    programs.harness.settings.commands.review = {
      description = "Launch an independent review of the specified target or latest changes";
      subagent = false;
      template = ''
        User's review request: $ARGUMENTS

        ${review}
      '';
    };
    xdg.configFile =
      {
        "opencode/AGENTS.md".source = ../assets/_AGENTS.md;
        "opencode/agents/coordinator.md" = coordinator "Coordinate subagents and answer simple questions directly from session context." [
          "For implementation and other non-review work, escalate to `complex` only"
          "when `general` has demonstrated inefficiency, repeated failure, or inability"
          "to make useful progress on a clear, bounded assignment."
        ];
        "opencode/agents/coordinator-complex.md" = coordinator "Coordinate complex workers and use explore for read-only exploration." [
          "Use `complex` for every other delegated task, including implementation,"
          "review, validation, and integration. Never delegate to `general`."
        ];
      }
      // files "skills" (source: baseNameOf source != ".gitkeep")
      // files "agents" markdown;
  };
}
