{
  description = "Sam — isolated 1:1 clone of Tern's Carly assistant";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = {
    self,
    nixpkgs,
  }: let
    systems = ["x86_64-linux" "aarch64-linux"];
    forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
  in {
    packages = forAll (pkgs: let
      runtimePath = pkgs.lib.makeBinPath [pkgs.bun pkgs.util-linux pkgs.resvg pkgs.coreutils];
      samPkg = pkgs.stdenvNoCC.mkDerivation {
        pname = "sam";
        version = "0.1.0";
        src = ./.;
        nativeBuildInputs = [pkgs.makeWrapper];
        dontBuild = true;
        installPhase = ''
          mkdir -p $out/share/sam/src $out/share/sam/bin $out/share/sam/plugin/bin $out/bin
          cp -r src/* $out/share/sam/src/
          cp bin/sam-host bin/sam-ui-client $out/share/sam/bin/
          chmod +x $out/share/sam/bin/sam-host $out/share/sam/bin/sam-ui-client
          cp plugin/plugin.toml plugin/host.luau plugin/window.luau plugin/sam.css $out/share/sam/plugin/

          makeWrapper ${pkgs.bun}/bin/bun $out/bin/sam-host \
            --add-flags "$out/share/sam/bin/sam-host" \
            --prefix PATH : ${runtimePath} \
            --set-default SAM_RESVG_BIN ${pkgs.resvg}/bin/resvg

          makeWrapper ${pkgs.bun}/bin/bun $out/bin/sam-ui-client \
            --add-flags "$out/share/sam/bin/sam-ui-client" \
            --prefix PATH : ${runtimePath}

          ln -s $out/bin/sam-host $out/share/sam/plugin/bin/sam-host
          ln -s $out/bin/sam-ui-client $out/share/sam/plugin/bin/sam-ui-client
        '';
      };
    in {
      default = samPkg;
      plugin = pkgs.runCommand "sam-tern-plugin" {} ''
        ln -s ${samPkg}/share/sam/plugin $out
      '';
    });

    checks = forAll (pkgs: {
      e2e = pkgs.runCommand "sam-e2e" {
        nativeBuildInputs = [pkgs.bun pkgs.util-linux pkgs.resvg];
      } ''
        export HOME="$TMPDIR/home"
        mkdir -p "$HOME"
        cp -r ${./.} "$TMPDIR/src"
        chmod -R u+w "$TMPDIR/src"
        bun test "$TMPDIR/src/tests/e2e.ts"
        touch $out
      '';
    });
  };
}
