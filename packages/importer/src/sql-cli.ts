import { reportFailure, runImportCommand } from "./import-command.ts";

runImportCommand(false).catch(reportFailure);
