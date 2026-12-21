import { DEFAULT_GATE_PORT } from "@sharedcraft/shared";

export function parseHostPort(address: string, defaultPort = DEFAULT_GATE_PORT): { host: string; port: number } {
  const trimmed = address.trim();
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon > 0) {
    const host = trimmed.slice(0, lastColon);
    const port = Number(trimmed.slice(lastColon + 1));
    if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host, port };
    }
  }
  return { host: trimmed, port: defaultPort };
}

export interface PlayitSetupMethod {
  id: "official" | "docker" | "manual";
  title: string;
  steps: string[];
  command?: string;
}

export interface PlayitSetupGuide {
  platform: NodeJS.Platform;
  targetLocalPort: number;
  downloadUrl: string;
  methods: PlayitSetupMethod[];
}

/**
 * Returns OS-specific playit.gg setup instructions verified against current playit.gg docs.
 * For macOS (Intel & Apple Silicon), offers:
 *  1. Official universal macOS .pkg installer (playit.app + playitd LaunchAgent)
 *  2. Official Docker image (ghcr.io/playit-cloud/playit-agent:latest)
 *  3. Manual tunnel address entry
 */
export function getPlayitSetupGuide(platform: NodeJS.Platform = process.platform): PlayitSetupGuide {
  const downloadUrl = "https://playit.gg/download";
  const targetLocalPort = DEFAULT_GATE_PORT;

  if (platform === "darwin") {
    return {
      platform,
      targetLocalPort,
      downloadUrl,
      methods: [
        {
          id: "official",
          title: "Official macOS Universal Installer (.pkg — Apple Silicon & Intel)",
          steps: [
            `Download the official macOS .pkg installer (or portable playit-macos-universal.tar.gz) from ${downloadUrl}.`,
            "Open the .pkg installer to install playit.app and the playitd background LaunchAgent.",
            "Claim your agent in your playit.gg dashboard and create a Minecraft Java TCP tunnel pointing to 127.0.0.1:25565.",
            "Copy the assigned *.gl.joinmc.link address and paste it into SharedCraft's playit address field.",
          ],
        },
        {
          id: "docker",
          title: "Official Docker Container (ghcr.io/playit-cloud/playit-agent)",
          steps: [
            "Create a playit.gg agent secret in your dashboard.",
            "Run the official playit-agent container with Docker Desktop and point the tunnel's local address to host.docker.internal:25565.",
            "Paste the assigned playit.gg address into SharedCraft.",
          ],
          command:
            "docker run -d --name playit --restart unless-stopped -e SECRET_KEY=YOUR_SECRET ghcr.io/playit-cloud/playit-agent:latest",
        },
        {
          id: "manual",
          title: "Manual Tunnel Address",
          steps: [
            "If you already run playit.gg (or another TCP tunnel) forwarding to local port 25565, simply enter your public host:port address in SharedCraft and click Save Settings.",
          ],
        },
      ],
    };
  }

  if (platform === "win32") {
    return {
      platform,
      targetLocalPort,
      downloadUrl,
      methods: [
        {
          id: "official",
          title: "Official Windows Installer / Executable",
          steps: [
            `Download the Windows playit.gg installer from ${downloadUrl} and run it.`,
            "Open the claim URL printed by playit to link the agent to your account.",
            "Add a Minecraft Java TCP tunnel pointing to 127.0.0.1:25565 (SharedCraft's Host Gate, NOT 25566).",
            "Paste the assigned *.gl.joinmc.link address into SharedCraft and click Save Settings.",
          ],
        },
        {
          id: "manual",
          title: "Manual Tunnel Address",
          steps: [
            "Enter any existing playit.gg address pointing to local port 25565 and click Save Settings.",
          ],
        },
      ],
    };
  }

  return {
    platform,
    targetLocalPort,
    downloadUrl,
    methods: [
      {
        id: "official",
        title: "Official Linux Package / Binary",
        steps: [
          `Install the official playit agent from ${downloadUrl} (apt repository, .deb, or standalone binary).`,
          "Run `playit`, claim your agent in your playit.gg dashboard, and create a Minecraft Java TCP tunnel pointing to 127.0.0.1:25565.",
          "Paste the assigned *.gl.joinmc.link address into SharedCraft and click Save Settings.",
        ],
      },
      {
        id: "docker",
        title: "Official Docker Container (--network host)",
        steps: [
          "Run the official container with host networking so it reaches SharedCraft's Gate on 127.0.0.1:25565.",
        ],
        command:
          "docker run -d --name playit --restart unless-stopped --network host -e SECRET_KEY=YOUR_SECRET ghcr.io/playit-cloud/playit-agent:latest",
      },
      {
        id: "manual",
        title: "Manual Tunnel Address",
        steps: [
          "Enter any existing playit.gg address pointing to local port 25565 and click Save Settings.",
        ],
      },
    ],
  };
}
