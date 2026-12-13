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
in {
  config = lib.mkIf config.programs.harness.enable {
    xdg.configFile =
      {"opencode/AGENTS.md".source = ../assets/_AGENTS.md;}
      // files "skills" (source: baseNameOf source != ".gitkeep")
      // files "commands" markdown;
  };
}
