import {FeatureGuard} from "../entitlements/feature.guard";
import {RequireFeature} from "../entitlements/decorators/require-feature.decorator";
import {Body,Controller,Get,Header,Param,Post,Query,Req,UseGuards,UseFilters} from "@nestjs/common";
import {JwtAuthGuard} from "../auth/jwt-auth.guard";
import type {AuthRequest} from "../common/auth-user";
import {CertificateStorageFilter} from "./certificate-storage.filter";
import {CertificatesService} from "./certificates.service";
@Controller("certificates")
@UseGuards(JwtAuthGuard)
@UseFilters(CertificateStorageFilter)
export class CertificatesController{
 constructor(private readonly service:CertificatesService){}
 @Get("templates") @Header("Cache-Control","private, no-store")
 templates(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string){return this.service.templates(req.user,schoolId,branchId);}
 @Get("templates/:id") @Header("Cache-Control","private, no-store")
 template(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Param("id") id:string){return this.service.template(req.user,schoolId,branchId,id);}
 @Post("templates") @UseGuards(FeatureGuard) @RequireFeature("reports") @Header("Cache-Control","private, no-store")
 saveTemplate(@Req() req:AuthRequest,@Body() body:unknown){return this.service.saveTemplate(req.user,body);}
 @Get("lookup") @Header("Cache-Control","private, no-store")
 lookup(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Query("id") id:string,@Query("token") token:string){return this.service.lookup(req.user,schoolId,branchId,id,token);}
 @Get() @Header("Cache-Control","private, no-store")
 list(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Query("search") search:string,@Query("status") status:string,@Query("page") page:string){return this.service.list(req.user,schoolId,branchId,search,status,page);}
 @Post("issue") @UseGuards(FeatureGuard) @RequireFeature("reports") @Header("Cache-Control","private, no-store")
 issue(@Req() req:AuthRequest,@Body() body:unknown){return this.service.issue(req.user,body);}
 @Post("print") @Header("Cache-Control","private, no-store")
 print(@Req() req:AuthRequest,@Body() body:unknown){return this.service.print(req.user,body);}
 @Post("revoke") @Header("Cache-Control","private, no-store")
 revoke(@Req() req:AuthRequest,@Body() body:unknown){return this.service.revoke(req.user,body);}
}
@Controller("certificates/verify")
@UseFilters(CertificateStorageFilter)
export class PublicCertificateController{
 constructor(private readonly service:CertificatesService){}
 @Get(":token") @Header("Cache-Control","no-store") @Header("X-Robots-Tag","noindex, nofollow")
 verify(@Param("token") token:string){return this.service.verify(token);}
}
