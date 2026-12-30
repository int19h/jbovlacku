import { reportFailure, runImportCommand } from "./import-command.ts";

runImportCommand(true).catch(reportFailure);
