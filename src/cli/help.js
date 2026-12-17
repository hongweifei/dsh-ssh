/** The text printed by `dsh-ssh --help`. */


export const HELP = `dsh-ssh — manage SSH hosts for the dsh-ssh tools

Usage: dsh-ssh <command> [options]

  path                        Print the config file in use
  list                        List configured hosts
  show <name>                 Show one host
  add [options]               Add a host (asks for anything missing)
  edit <name> [options]       Change a host
  remove <name>               Delete a host
  test <name>                 Connect and run a probe command
  exec <name> -- <command>    Run one command in the persistent shell
  gui                         Open the tkinter configuration window
  gui --detach                Open it and return at once, for a double-clicked launcher
  mcp                         Run the MCP stdio server here (foreground)
  serve <start|stop|status|logs>
                              Manage the background MCP HTTP service
  client <show|add|remove>    Register this endpoint in a client config file

Host options
  --name <alias>  --host <addr>  --port <n>  --user <name>
  --os auto|linux|macos|windows  --auth agent|key|password
  --identity <path>              private key for --auth key
  --password-env <VAR>           read the password from an environment variable
  --password-file <path>         read the password from a file
  --password <text>              inline password (stored in plain text)
  --description <text>  --extra <Key=Value>  --timeout <ms>

Service options (serve start)
  --host <addr>       bind address, default 127.0.0.1
  --port <n>          port, default 8765 (0 = pick a free one)
  --path </mcp>       endpoint path
  --token <secret>    require "Authorization: Bearer <secret>"
  --token-env <VAR>   read the token from an environment variable instead
  --session-idle-ms <n>

Global options
  --config <path>   config.json to use (default: config/config.json in the program folder)
  --encoding auto|utf8|gbk
`

/** Read the config path from global flags. */
