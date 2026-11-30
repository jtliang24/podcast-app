{
  description = "Podcast App dev environment";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = { self, nixpkgs }:
    let
      supportedSystems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];
      forEachSupportedSystem = f:
        nixpkgs.lib.genAttrs supportedSystems (system:
          f {
            pkgs = import nixpkgs { inherit system; };
          });
    in
    {
      devShells = forEachSupportedSystem ({ pkgs }: {
        default = pkgs.mkShell {
          packages = [
            pkgs.zulu
            pkgs.nodejs
            pkgs.typescript
            pkgs.typescript-language-server
            pkgs.tailwindcss
          ];

          shellHook = ''
            echo "⚡ Podcast App Dev Environment"

            # Automatically install npm dependencies if node_modules doesn't exist
            # or is stale. The stamp records the manifest hash from the last
            # successful install, so a changed package.json or lockfile (e.g.
            # after a pull or branch switch) triggers a reinstall.
            npm_stamp="node_modules/.flake-npm-stamp"
            npm_hash() { cat package.json package-lock.json 2>/dev/null | sha256sum | cut -d' ' -f1; }
            if [ ! -d "node_modules" ]; then
              echo "📦 node_modules not found. Installing..."
            elif [ "$(cat "$npm_stamp" 2>/dev/null)" != "$(npm_hash)" ]; then
              echo "📦 npm dependencies changed. Installing..."
            else
              npm_up_to_date=1
            fi
            if [ -z "''${npm_up_to_date:-}" ]; then
              if npm install; then
                npm_hash > "$npm_stamp"
              else
                echo "⚠️  npm install failed; dependencies may be out of date."
              fi
            fi
            unset npm_stamp npm_up_to_date
            unset -f npm_hash

            # Add node_modules binaries to PATH
            export PATH="$PWD/node_modules/.bin:$PATH"

            echo "✅ Environment ready. Run 'npm run start-app' to start."
          '';
        };
      });
    };
}
