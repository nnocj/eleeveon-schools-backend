import { Module } from "@nestjs/common";
import { PlatformOperationsController } from "./platform-operations.controller";
import { SupportModule } from "../support/support.module";
@Module({imports:[SupportModule],controllers:[PlatformOperationsController]})
export class PlatformOperationsModule{}
