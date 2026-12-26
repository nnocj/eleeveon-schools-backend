import {Body,Controller,Get,Header,Param,Post,Query,Req,UseGuards} from "@nestjs/common";
import {JwtAuthGuard} from "../auth/jwt-auth.guard";
import {FeatureGuard} from "../entitlements/feature.guard";
import {RequireFeature} from "../entitlements/decorators/require-feature.decorator";
import type {AuthRequest} from "../common/auth-user";
import {AcademicTemplatesService} from "./academic-templates.service";
@Controller("academic-templates") @UseGuards(JwtAuthGuard)
export class AcademicTemplatesController{
 constructor(private readonly service:AcademicTemplatesService){}
 @Get() @Header("Cache-Control","private, no-store")
 list(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Query("kind") kind:string){return this.service.list(req.user,schoolId,branchId,kind);}
 @Get("assignments") @Header("Cache-Control","private, no-store")
 assignments(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Query("kind") kind:string){return this.service.assignments(req.user,schoolId,branchId,kind);}
 @Post("assignments") @UseGuards(FeatureGuard) @RequireFeature("reports") @Header("Cache-Control","private, no-store")
 assign(@Req() req:AuthRequest,@Body() body:unknown){return this.service.assign(req.user,body);}
 @Get(":id") @Header("Cache-Control","private, no-store")
 get(@Req() req:AuthRequest,@Query("schoolId") schoolId:string,@Query("branchId") branchId:string,@Param("id") id:string){return this.service.get(req.user,schoolId,branchId,id);}
 @Post() @UseGuards(FeatureGuard) @RequireFeature("reports") @Header("Cache-Control","private, no-store")
 publish(@Req() req:AuthRequest,@Body() body:unknown){return this.service.publish(req.user,body);}
 @Post("archive") @Header("Cache-Control","private, no-store")
 archive(@Req() req:AuthRequest,@Body() body:unknown){return this.service.archive(req.user,body);}
}
