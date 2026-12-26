import {EntitlementsModule} from "../entitlements/entitlements.module";
import {Module} from "@nestjs/common";
import {PrismaModule} from "../prisma/prisma.module";
import {CertificatesController,PublicCertificateController} from "./certificates.controller";
import {CertificatesService} from "./certificates.service";
@Module({imports:[PrismaModule,EntitlementsModule],controllers:[CertificatesController,PublicCertificateController],providers:[CertificatesService]})
export class CertificatesModule{}
