import { IsEmail, IsObject, IsOptional, IsString, MinLength, MaxLength, IsIn } from "class-validator";

export class RegisterDto {
  @IsString()
  @MinLength(2)
  accountName!: string;

  @IsString()
  @MinLength(2)
  fullName!: string;

  @IsEmail()
  email!: string;

  @IsOptional()
  @IsString()
  phone?: string;

  @IsString()
  @MinLength(6)
  password!: string;

  @IsOptional()
  @IsString()
  selectedPlanId?: string;

  @IsOptional()
  @IsObject()
  commercialTrial?: Record<string, unknown>;

  @IsOptional()
  @IsString()
  selectedBillingCycle?: string;
}

export class LoginDto {
  @IsEmail()
  email!: string;

  @IsString()
  @MinLength(6)
  password!: string;
}

export class GoogleChallengeDto {
  @IsIn(["login", "register"])
  purpose!: "login" | "register";
}

export class GoogleLoginDto {
  @IsString()
  @MinLength(20)
  @MaxLength(12000)
  credential!: string;
}

export class GoogleRegisterDto extends GoogleLoginDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  selectedBillingCycle?: string;

  @IsString()
  @MinLength(2)
  @MaxLength(200)
  accountName!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  selectedPlanId?: string;

  @IsOptional()
  @IsObject()
  commercialTrial?: Record<string, unknown>;
}

export class GoogleLinkDto extends GoogleLoginDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  currentPassword!: string;
}
