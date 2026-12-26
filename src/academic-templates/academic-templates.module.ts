import {Module} from "@nestjs/common";
import {PrismaModule} from "../prisma/prisma.module";
import {EntitlementsModule} from "../entitlements/entitlements.module";
import {AcademicTemplatesController} from "./academic-templates.controller";
import {AcademicTemplatesService} from "./academic-templates.service";
@Module({imports:[PrismaModule,EntitlementsModule],controllers:[AcademicTemplatesController],providers:[AcademicTemplatesService]})
export class AcademicTemplatesModule{}
