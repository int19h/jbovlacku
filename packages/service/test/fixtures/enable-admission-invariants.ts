import { DictionaryService } from "../../src/service.ts";
import { checkAdmissionInvariants } from "./reference-admission.ts";

DictionaryService.admissionInvariantChecker = checkAdmissionInvariants;
